'use strict';
/**
 * PPBR (Pickup Pickleball Rating) — standalone pilot server.
 * Express + SQLite (node:sqlite). Serves the mobile web UI from /public and a
 * small JSON API. Single service; listens on process.env.PORT (default 3000).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { db, DB_PATH, nowIso } = require('./lib/db');
const { createBackupManager, backupTokenAuthorized } = require('./lib/backup');
const { computeDeltas, round3 } = require('./lib/engine');
const { FORMAT_LABELS, GAME_FORMATS, buildRound } = require('./lib/formats');
const { escXml, formatSessionWhen, renderInvitePng, renderJoinInvitePng, renderCrewInvitePng } = require('./lib/session-invite');

const app = express();
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const backups = createBackupManager({ db, dbPath: DB_PATH });
const VETO_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h from when the score is ENTERED
const SESH_KEEP_MS = 24 * 60 * 60 * 1000; // an over sesh stays for final stats, then clutter goes

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
const bad = (res, status, msg) => res.status(status).json({ error: msg });

/* ---------------- players ---------------- */

const getPlayer = (id) => db.prepare('SELECT * FROM players WHERE id = ?').get(id);

function ppbrAt(playerId, cutoffIso) {
  const row = db.prepare(
    'SELECT ppbr_after FROM rating_history WHERE player_id = ? AND created_at <= ? ORDER BY id DESC LIMIT 1'
  ).get(playerId, cutoffIso);
  if (row) return row.ppbr_after;
  const first = db.prepare(
    'SELECT ppbr_before, ppbr_after FROM rating_history WHERE player_id = ? ORDER BY id ASC LIMIT 1'
  ).get(playerId);
  if (!first) return null;
  return first.ppbr_before !== null ? first.ppbr_before : first.ppbr_after;
}

function trendFor(player, days) {
  const cutoff = new Date(Date.now() - days * 864e5).toISOString();
  const then = ppbrAt(player.id, cutoff);
  if (then === null) return 0;
  return round3(player.ppbr - then);
}

/* Lifetime stats from counted games only (voided games never count),
   across every crew — one PPBR, one stat line: record, win %, average
   point differential per game, underdog wins, current streak, pickles
   dealt/eaten, best partner. (PF/PA totals stay in the payload but the
   card no longer shows them — Larry, Dec 9, 2026: the totals clutter
   the card as they grow; the per-game average is the useful number.) */
function statsFor(playerId) {
  const games = db.prepare(
    "SELECT id, a1, a2, b1, b2, score_a, score_b FROM games WHERE status = 'counted' AND (a1 = ? OR a2 = ? OR b1 = ? OR b2 = ?) ORDER BY id ASC"
  ).all(playerId, playerId, playerId, playerId);
  let wins = 0, ptsFor = 0, ptsAgainst = 0, picklesDealt = 0, picklesEaten = 0;
  const results = [];
  const partners = new Map();
  for (const g of games) {
    const onA = g.a1 === playerId || g.a2 === playerId;
    const mine = onA ? g.score_a : g.score_b;
    const theirs = onA ? g.score_b : g.score_a;
    const won = mine > theirs;
    if (won) wins++;
    ptsFor += mine; ptsAgainst += theirs;
    if (theirs === 0) picklesDealt++;
    if (mine === 0) picklesEaten++;
    results.push(won ? 'W' : 'L');
    const partnerId = g.a1 === playerId ? g.a2 : g.a2 === playerId ? g.a1 : g.b1 === playerId ? g.b2 : g.b1;
    const rec = partners.get(partnerId) || { games: 0, wins: 0, lastGameId: 0 };
    rec.games++; if (won) rec.wins++;
    rec.lastGameId = g.id;
    partners.set(partnerId, rec);
  }
  let streak = null;
  if (results.length) {
    const last = results[results.length - 1];
    let n = 0;
    for (let i = results.length - 1; i >= 0 && results[i] === last; i--) n++;
    streak = { type: last, count: n };
  }
  /* Underdog wins: games won when your team's average PPI going in was
     lower than the other team's. Pre-game ratings come from each game's
     rating_history rows (ppbr_before) — exact, even after a recompute
     rebuilds the history. A game with any rating missing is skipped. */
  let underdogWins = 0;
  if (games.length) {
    const ids = games.map(g => g.id);
    const rows = db.prepare(
      `SELECT game_id, player_id, ppbr_before FROM rating_history WHERE type = 'game' AND ppbr_before IS NOT NULL AND game_id IN (${ids.map(() => '?').join(',')})`
    ).all(...ids);
    const pre = new Map();
    for (const r of rows) pre.set(r.game_id + ':' + r.player_id, r.ppbr_before);
    for (const g of games) {
      const onA = g.a1 === playerId || g.a2 === playerId;
      const won = (onA ? g.score_a : g.score_b) > (onA ? g.score_b : g.score_a);
      if (!won) continue;
      const mateId = g.a1 === playerId ? g.a2 : g.a2 === playerId ? g.a1 : g.b1 === playerId ? g.b2 : g.b1;
      const oppIds = onA ? [g.b1, g.b2] : [g.a1, g.a2];
      const mine = [pre.get(g.id + ':' + playerId), pre.get(g.id + ':' + mateId)];
      const theirs = [pre.get(g.id + ':' + oppIds[0]), pre.get(g.id + ':' + oppIds[1])];
      if (mine.includes(undefined) || theirs.includes(undefined)) continue;
      if ((mine[0] + mine[1]) / 2 < (theirs[0] + theirs[1]) / 2) underdogWins++;
    }
  }
  /* Best partner: most wins together; ties broken by the better record
     together (win %), then by the most recent game together. */
  let bestCand = null;
  for (const [pid, rec] of partners) {
    const pct = rec.wins / rec.games;
    if (!bestCand || rec.wins > bestCand.wins
      || (rec.wins === bestCand.wins && pct > bestCand.wins / bestCand.games)
      || (rec.wins === bestCand.wins && pct === bestCand.wins / bestCand.games && rec.lastGameId > bestCand.lastGameId)) {
      bestCand = { pid, wins: rec.wins, games: rec.games, lastGameId: rec.lastGameId };
    }
  }
  let bestPartner = null;
  if (bestCand) {
    const prow = db.prepare('SELECT name FROM players WHERE id = ?').get(bestCand.pid);
    bestPartner = { name: prow ? prow.name : 'Player', wins: bestCand.wins, games: bestCand.games };
  }
  const total = games.length;
  return {
    games: total, wins, losses: total - wins,
    winPct: total ? round3(wins / total) : 0,
    pointsFor: ptsFor, pointsAgainst: ptsAgainst, pointDiff: ptsFor - ptsAgainst,
    avgPointDiff: total ? Math.round(((ptsFor - ptsAgainst) / total) * 10) / 10 : 0,
    underdogWins,
    streak, picklesDealt, picklesEaten, bestPartner,
  };
}

/* The self-reported rating currently on a card was entered by the latest
   baseline/rebaseline event. History-row order (not a client-supplied or
   external date) is the source of truth, so existing cards backfill from
   sign-up or their latest rebaseline with no migration. A card whose
   history is somehow missing falls back to its creation date. */
function ratingEntryFor(p) {
  const row = db.prepare(
    `SELECT type, created_at FROM rating_history
     WHERE player_id = ? AND type IN ('baseline', 'rebaseline')
     ORDER BY id DESC LIMIT 1`
  ).get(p.id);
  return row
    ? { ratingEnteredAt: row.created_at, ratingEntryType: row.type }
    : { ratingEnteredAt: p.created_at, ratingEntryType: 'baseline' };
}

/* Counted games since a player's latest rebaseline, for the quick
   recalibration ramp. The game history row must come after the rebaseline
   row, and the game must currently be counted: a vetoed game therefore
   does not consume the 10-game window, while undoing that veto counts it
   again. Returns null when the player has never recalibrated. */
function recalibrationGamesFor(playerId) {
  const latest = db.prepare(
    `SELECT id FROM rating_history
     WHERE player_id = ? AND type = 'rebaseline'
     ORDER BY id DESC LIMIT 1`
  ).get(playerId);
  if (!latest) return null;
  return db.prepare(
    `SELECT COUNT(DISTINCT h.game_id) AS n
     FROM rating_history h
     JOIN games g ON g.id = h.game_id
     WHERE h.player_id = ? AND h.type = 'game' AND h.id > ?
       AND g.status = 'counted'`
  ).get(playerId, latest.id).n;
}

/* Crews Reppin (Larry, Dec 11, 2026): the up-to-three regular crews
   on a player's card, in the order they joined them. The flag is on
   the membership, so a crew left or deleted is already gone here;
   seshes are excluded even if a stray flag ever landed on one. */
function reppedCrewsFor(playerId) {
  return db.prepare(
    `SELECT c.id, c.name FROM crew_members m JOIN crews c ON c.id = m.crew_id
     WHERE m.player_id = ? AND m.repped = 1 AND COALESCE(c.kind, 'crew') = 'crew'
     ORDER BY m.joined_at ASC, c.id ASC LIMIT 3`
  ).all(playerId);
}

function publicPlayer(p) {
  if (!p) return null;
  return {
    id: p.id,
    name: p.name,
    firstName: p.name.trim().split(/\s+/)[0],
    officialDupr: p.official_dupr,
    duprId: p.dupr_id,
    // phone is deliberately NOT exposed: it stays server-side, used only for card reclaim.
    ppbr: p.ppbr,
    baselinePpbr: p.baseline_ppbr,
    photo: p.photo,
    gamesPlayed: p.games_played,
    trend7: trendFor(p, 7),
    trend14: trendFor(p, 14),
    stats: statsFor(p.id),
    ...ratingEntryFor(p),
    reppedCrews: reppedCrewsFor(p.id),
    createdAt: p.created_at,
  };
}

function validDupr(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1.0 && n <= 8.5;
}

/* ---------------- bootstrap / crews ---------------- */

app.get('/api/bootstrap', (req, res) => {
  autoStartDueSessions();
  const crews = db.prepare(`
    SELECT c.id, c.name, c.join_code AS joinCode, c.show_awards AS showAwards,
           (SELECT COUNT(*) FROM crew_members m WHERE m.crew_id = c.id) AS memberCount
    FROM crews c ORDER BY c.id`).all()
    .map(c => ({ ...c, showAwards: c.showAwards !== 0 }));
  const playerCount = db.prepare('SELECT COUNT(*) AS n FROM players WHERE removed_at IS NULL').get().n;
  res.json({ crews, playerCount });
});

const phoneDigits = (v) => String(v || '').replace(/\D/g, '').replace(/^1(\d{10})$/, '$1');

app.post('/api/players', (req, res) => {
  const { name, officialDupr, duprId, phone } = req.body || {};
  if (!name || !String(name).trim()) return bad(res, 400, 'Please enter your name.');
  if (!validDupr(officialDupr)) return bad(res, 400, 'Please enter your current rating (a number like 3.85).');
  if (phoneDigits(phone).length < 7) return bad(res, 400, 'Please enter your phone number — it is how you get your card back on any phone or browser.');
  /* One card per phone number: if this number already has a card, don't make
     a duplicate — tell the client so it can offer to load the existing card.
     (Removed players have phone NULL, so a removed number can sign up fresh.) */
  const wantDigits = phoneDigits(phone);
  const existing = db.prepare('SELECT * FROM players WHERE phone IS NOT NULL').all()
    .find(p => phoneDigits(p.phone) === wantDigits);
  if (existing) {
    return res.status(409).json({
      error: 'That phone number already has a player card.',
      code: 'DUPLICATE_PHONE',
      existingPlayer: publicPlayer(existing),
    });
  }
  const dupr = round3(Number(officialDupr));
  const ts = nowIso();
  const info = db.prepare(
    'INSERT INTO players (name, official_dupr, dupr_id, phone, ppbr, baseline_ppbr, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(String(name).trim(), dupr, duprId ? String(duprId).trim() : null, phone ? String(phone).trim() : null, dupr, dupr, ts);
  const id = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, NULL, ?, NULL, ?, ?, ?)')
    .run(id, 'baseline', dupr, 'Starting baseline from self-reported rating', ts);
  res.status(201).json({ player: publicPlayer(getPlayer(id)) });
});

/* Reclaim an existing card on a new phone/browser: match by legacy rating ID and/or
   phone number from the card. If both are given, both must match. */
app.post('/api/players/reclaim', (req, res) => {
  const { duprId, phone } = req.body || {};
  const wantId = duprId ? String(duprId).trim().toUpperCase() : '';
  const wantPhone = phoneDigits(phone);
  if (!wantId && !wantPhone) return bad(res, 400, 'Enter the phone number on your card.');
  const all = db.prepare('SELECT * FROM players').all();
  const matches = all.filter(p => {
    if (wantId && !(p.dupr_id && p.dupr_id.trim().toUpperCase() === wantId)) return false;
    if (wantPhone && phoneDigits(p.phone) !== wantPhone) return false;
    return true;
  });
  if (!matches.length) return bad(res, 404, 'No card found with that phone number. Check it and try again — or create your card above.');
  if (matches.length > 1) return bad(res, 409, 'That matches more than one card — ask Larry to sort it out.');
  res.json({ player: publicPlayer(matches[0]) });
});

/* Self-removal: a player deletes their own card and personal data.
   Their games STAY on record for the other three players, whose ratings do
   not change — the departed player is anonymized to "Former player" so the
   game history stays intact without keeping their identity. */
app.delete('/api/players/:id', (req, res) => {
  const p = getPlayer(Number(req.params.id));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const ts = nowIso();
  tx(() => {
    // Scheduled sessions first, while the card is still active: drop their
    // sign-ups (promoting the waitlist into any spot that opens) and cancel
    // upcoming sessions they organized, so nobody is left counting on a
    // sesh whose organizer is gone.
    removePlayerFromSessions(p.id, ts);
    // Format rosters keep the record (rounds, sit-outs, standings read
    // "Former player" like past games do), but a removed card is never
    // dealt into a new round.
    db.prepare('UPDATE format_attendees SET active = 0 WHERE player_id = ?').run(p.id);
    succeedCrewAdmins(p.id);
    db.prepare('DELETE FROM rating_history WHERE player_id = ?').run(p.id);
    db.prepare('DELETE FROM checkins WHERE player_id = ?').run(p.id);
    db.prepare('DELETE FROM crew_members WHERE player_id = ?').run(p.id);
    db.prepare('DELETE FROM activity WHERE player_id = ?').run(p.id);
    db.prepare("UPDATE players SET name = 'Former player', phone = NULL, dupr_id = NULL, photo = NULL, removed_at = ? WHERE id = ?")
      .run(ts, p.id);
  });
  res.json({ removed: true });
});

/* Directory of everyone with a card — powers the Players tab. Any
   cardholder can search all players (name, photo, PPI, games, crews);
   phone numbers are never included. An empty q lists everyone,
   alphabetical; a typed q ranks first/last-name prefix matches first. */
app.get('/api/players/directory', (req, res) => {
  const meP = getPlayer(Number(req.query.by));
  if (!meP || meP.removed_at) return bad(res, 404, 'Player not found.');
  const q = String(req.query.q || '').trim().toLowerCase();
  const rows = db.prepare('SELECT * FROM players WHERE removed_at IS NULL ORDER BY name ASC').all();
  const starts = [], contains = [];
  for (const p of rows) {
    const n = p.name.toLowerCase();
    if (q && !n.includes(q)) continue;
    (n.split(/\s+/).some(w => w.startsWith(q)) ? starts : contains).push(p);
  }
  const picked = [...starts, ...contains].slice(0, 100);
  const crewMap = new Map();
  if (picked.length) {
    const ids = picked.map(p => p.id);
    const links = db.prepare(`SELECT m.player_id AS pid, c.name FROM crew_members m JOIN crews c ON c.id = m.crew_id WHERE m.player_id IN (${ids.map(() => '?').join(',')}) ORDER BY c.id`).all(...ids);
    for (const l of links) {
      if (!crewMap.has(l.pid)) crewMap.set(l.pid, []);
      crewMap.get(l.pid).push(l.name);
    }
  }
  res.json({ results: picked.map(p => ({ ...publicPlayer(p), crews: crewMap.get(p.id) || [] })) });
});

/* Name search across the requester's own crews — powers the "Add from your
   other crews" picker. Prefix matches (first or last name) rank first, then
   substring matches. Only players who share a crew with the requester are
   visible, matching the app's crew-only visibility rule. */
app.get('/api/players/search', (req, res) => {
  const meP = getPlayer(Number(req.query.by));
  if (!meP || meP.removed_at) return bad(res, 404, 'Player not found.');
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q.length < 1) return res.json({ results: [] });
  // Global search (fixed Dec 9, 2026, Larry): the crew Quick Add picker
  // used to search ONLY players who already shared a crew with the
  // searcher, so someone who signed up through the general /join link
  // (card, no crew yet) could never be found or added to a crew. Now
  // every active cardholder is findable; players from your own crews
  // just rank first. Crew names ride along so the searcher can confirm
  // they found the right person (or see "no crew yet").
  const rows = db.prepare('SELECT * FROM players WHERE removed_at IS NULL ORDER BY name ASC').all();
  const mateIds = new Set(db.prepare(
    'SELECT DISTINCT player_id FROM crew_members WHERE crew_id IN (SELECT crew_id FROM crew_members WHERE player_id = ?)'
  ).all(meP.id).map(r => r.player_id));
  const starts = [], contains = [];
  for (const p of rows) {
    const name = p.name.toLowerCase();
    if (name.startsWith(q) || name.split(/\s+/).some(w => w.startsWith(q))) starts.push(p);
    else if (name.includes(q)) contains.push(p);
  }
  const matesFirst = (a, b) => (mateIds.has(b.id) ? 1 : 0) - (mateIds.has(a.id) ? 1 : 0);
  const picked = [...starts.sort(matesFirst), ...contains.sort(matesFirst)].slice(0, 10);
  const crewMap = new Map();
  if (picked.length) {
    const ids = picked.map(p => p.id);
    const links = db.prepare(`SELECT m.player_id AS pid, c.name FROM crew_members m JOIN crews c ON c.id = m.crew_id WHERE m.player_id IN (${ids.map(() => '?').join(',')}) ORDER BY c.id`).all(...ids);
    for (const l of links) {
      if (!crewMap.has(l.pid)) crewMap.set(l.pid, []);
      crewMap.get(l.pid).push(l.name);
    }
  }
  res.json({ results: picked.map(p => ({ ...publicPlayer(p), crews: crewMap.get(p.id) || [] })) });
});

app.get('/api/players/:id', (req, res) => {
  autoStartDueSessions(); // crews + Log game picker are never behind the clock
  const p = getPlayer(Number(req.params.id));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const crews = playerCrews(p.id);
  res.json({ player: publicPlayer(p), crews, currentSeshes: currentSeshes(crews), seshSessions: playerSeshSessions(p.id) });
});

app.post('/api/players/:id/photo', (req, res) => {
  const p = getPlayer(Number(req.params.id));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const { photo } = req.body || {};
  if (photo !== null && (typeof photo !== 'string' || !/^data:image\/(jpeg|png);base64,/.test(photo) || photo.length > 3_000_000)) {
    return bad(res, 400, 'That photo could not be saved. Try a different one.');
  }
  db.prepare('UPDATE players SET photo = ? WHERE id = ?').run(photo, p.id);
  res.json({ player: publicPlayer(getPlayer(p.id)) });
});

app.post('/api/players/:id/rebaseline', (req, res) => {
  const p = getPlayer(Number(req.params.id));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const { officialDupr } = req.body || {};
  if (!validDupr(officialDupr)) return bad(res, 400, 'Enter your current rating (a number like 3.85).');
  const dupr = round3(Number(officialDupr));
  const ts = nowIso();
  tx(() => {
    db.prepare('UPDATE players SET official_dupr = ?, ppbr = ?, baseline_ppbr = ? WHERE id = ?')
      .run(dupr, dupr, dupr, p.id);
    db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?)')
      .run(p.id, 'rebaseline', p.ppbr, dupr, 'Rebaselined to current self-reported rating', ts);
    const crews = db.prepare('SELECT crew_id FROM crew_members WHERE player_id = ?').all(p.id);
    for (const c of crews) {
      db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(c.crew_id, p.id, 'rebaseline', `${p.name} rebaselined to their current rating (${dupr.toFixed(2)})`, ts);
    }
  });
  res.json({ player: publicPlayer(getPlayer(p.id)) });
});

/* ---------------- rating recompute (admin) ---------------- */

/* Rebuild every player's PPI from their recorded history under the CURRENT
   engine: walk all rating_history rows in order, recomputing each game's
   deltas from the running ratings (exactly what the game endpoint would
   produce today), rewriting game_moves, the history chain, and each
   player's ppbr/games_played. Used when the formula itself changes, so one
   system applies to every game ever logged. Gated by the caller's own
   phone number — the same credential that reclaims a card. Idempotent:
   running it under an unchanged engine reproduces the current values. */
app.post('/api/admin/recompute', (req, res) => {
  const { playerId, phone } = req.body || {};
  const caller = getPlayer(Number(playerId));
  if (!caller || caller.removed_at) return bad(res, 404, 'Player not found.');
  const digits = (s) => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!caller.phone || digits(caller.phone) !== digits(phone)) {
    return bad(res, 403, 'Phone number does not match that player card.');
  }
  const result = recomputeAllRatings();
  res.json({ ok: true, gamesRecomputed: result.gamesRecomputed, playersChanged: result.playersChanged, changed: result.changed });
});

/* The recompute walk itself, shared by the endpoint above and the
   merge-players endpoint below. Rebuilds every player's ppbr and
   games_played from the rating_history event stream under the current
   engine, rewriting history rows and game_moves as it goes. A player
   with no history rows of their own (e.g. mid-merge) is advanced
   silently off their baseline_ppbr, exactly like a removed player. */
function recomputeAllRatings() {
  const players = db.prepare('SELECT * FROM players').all();
  const byId = new Map(players.map(p => [p.id, p]));
  const games = new Map(db.prepare('SELECT * FROM games').all().map(g => [g.id, g]));
  const history = db.prepare('SELECT * FROM rating_history ORDER BY id ASC').all();
  const current = new Map();   // player_id -> running ppbr
  const played = new Map();    // player_id -> running counted games (experience ramp)
  // player_id -> null, or { eligible:Set, counted:Set } for games first
  // encountered after that player's latest rebaseline in this event walk.
  // Keeping both sets makes replay match live play event by event: a veto
  // removes a game from the 10-game window, an un-veto restores it, and a
  // game from before the rebaseline can never enter the window later.
  const recalibration = new Map();
  const gameDeltas = new Map(); // game_id -> { playerId: delta }
  // Which (game, event, player) rows actually exist. A self-removed player's
  // rows are deleted, so their running state must be advanced silently by
  // the other players' rows for the same game events.
  const rowKeys = new Set(history.map(h => `${h.game_id}|${h.type}|${h.player_id}`));
  const shadowDone = new Set(); // silent state moves already applied for row-less players
  const ratingOf = (id) => current.get(id) ?? byId.get(id)?.baseline_ppbr ?? 3.5;
  const updateRecalibrationWindow = (id, gameId, sign) => {
    const recal = recalibration.get(id);
    if (!recal || !recal.eligible.has(gameId)) return;
    if (sign < 0) recal.counted.delete(gameId);
    else recal.counted.add(gameId);
  };
  const changed = [];
  tx(() => {
    for (const p of players) { current.set(p.id, null); played.set(p.id, 0); recalibration.set(p.id, null); }
    const setRow = (h, before, after) =>
      db.prepare('UPDATE rating_history SET ppbr_before = ?, ppbr_after = ? WHERE id = ?').run(before, after, h.id);
    for (const h of history) {
      const pid = h.player_id;
      if (h.type === 'baseline' || h.type === 'rebaseline') {
        const before = current.get(pid);
        current.set(pid, h.ppbr_after);
        if (h.type === 'rebaseline') {
          setRow(h, before, h.ppbr_after);
          recalibration.set(pid, { eligible: new Set(), counted: new Set() });
        }
        continue;
      }
      const g = games.get(h.game_id);
      if (!g) continue;
      if (!gameDeltas.has(g.id)) {
        const stub = (id) => ({
          id, ppbr: ratingOf(id), games_played: played.get(id) || 0,
          recalibration_games: recalibration.get(id) ? recalibration.get(id).counted.size : null,
        });
        const raw = computeDeltas(
          { a1: stub(g.a1), a2: stub(g.a2), b1: stub(g.b1), b2: stub(g.b2) }, g.score_a, g.score_b);
        const dmap = { applied: {} };
        for (const id of [g.a1, g.a2, g.b1, g.b2]) {
          dmap[id] = round3(raw[id]);
          const before = ratingOf(id);
          dmap.applied[id] = { before, after: round3(before + dmap[id]) };
          current.set(id, dmap.applied[id].after);
          played.set(id, (played.get(id) || 0) + 1);
          const recal = recalibration.get(id);
          if (recal) { recal.eligible.add(g.id); recal.counted.add(g.id); }
          db.prepare('INSERT INTO game_moves (game_id, player_id, delta) VALUES (?, ?, ?) ' +
            'ON CONFLICT(game_id, player_id) DO UPDATE SET delta = excluded.delta').run(g.id, id, dmap[id]);
        }
        gameDeltas.set(g.id, dmap);
      }
      const d = gameDeltas.get(g.id)[pid];
      if (d === undefined) continue;
      let before, after;
      if (h.type === 'game') {
        // The game's application was captured when its deltas were computed
        // (all four players advance together, even a player whose own
        // history row was later deleted by a self-removal).
        const applied = gameDeltas.get(g.id).applied[pid];
        before = applied.before; after = applied.after;
      } else if (h.type === 'veto_reversal' || h.type === 'veto_restore') {
        const sign = h.type === 'veto_reversal' ? -1 : 1;
        before = ratingOf(pid); after = round3(before + sign * d);
        played.set(pid, sign < 0 ? Math.max(0, (played.get(pid) || 0) - 1) : (played.get(pid) || 0) + 1);
        updateRecalibrationWindow(pid, g.id, sign);
        current.set(pid, after);
        // Participants whose own row for this event was deleted (self-
        // removal) still need their shadow state moved, or later games
        // involving them would be priced off a stale rating. Exactly once
        // per event — the surviving players each have their own row, and
        // this branch runs for every one of them.
        for (const otherId of [g.a1, g.a2, g.b1, g.b2]) {
          if (otherId === pid || rowKeys.has(`${g.id}|${h.type}|${otherId}`)) continue;
          const skey = `${g.id}|${h.type}|${otherId}`;
          if (shadowDone.has(skey)) continue;
          shadowDone.add(skey);
          const od = gameDeltas.get(g.id)[otherId];
          if (od === undefined) continue;
          current.set(otherId, round3(ratingOf(otherId) + sign * od));
          played.set(otherId, sign < 0 ? Math.max(0, (played.get(otherId) || 0) - 1) : (played.get(otherId) || 0) + 1);
          updateRecalibrationWindow(otherId, g.id, sign);
        }
      } else continue;
      setRow(h, before, after);
    }
    for (const p of players) {
      if (p.removed_at) continue;
      const finalPpbr = current.get(p.id);
      if (finalPpbr === null || finalPpbr === undefined) continue;
      const n = db.prepare("SELECT COUNT(*) AS n FROM games WHERE status = 'counted' AND (a1 = ? OR a2 = ? OR b1 = ? OR b2 = ?)")
        .get(p.id, p.id, p.id, p.id).n;
      db.prepare('UPDATE players SET ppbr = ?, games_played = ? WHERE id = ?').run(finalPpbr, n, p.id);
      if (Math.abs(finalPpbr - p.ppbr) > 0.0005) changed.push({ id: p.id, name: p.name, from: p.ppbr, to: finalPpbr });
    }
  });
  return { gamesRecomputed: gameDeltas.size, playersChanged: changed.length, changed };
}

/* ---------------- merge a removed card into a new card ----------------
   When a player removes their card and later signs up fresh, their games
   still exist — they point at the removed card, which is why the games
   stay intact for everyone else. This merge re-points those games at the
   new card, restores the ORIGINAL baseline (removal keeps baseline_ppbr
   and official_dupr on the old row), rebuilds every rating with the
   shared recompute walk, then rewrites the player's own history rows as
   one continuous chain. Authorized by the new card's phone number, the
   same credential as card reclaim and recompute. */
function rebuildPlayerHistory(playerId, baseline) {
  const games = db.prepare('SELECT * FROM games WHERE a1 = ? OR a2 = ? OR b1 = ? OR b2 = ? ORDER BY created_at ASC, id ASC')
    .all(playerId, playerId, playerId, playerId);
  // One row per game, in the order the games were played. Veto events are
  // NOT re-inserted as rows: the recompute walk keys its silent state
  // moves for row-less players off the ABSENCE of their veto rows, so a
  // re-inserted veto row would be applied a second time by a future
  // recompute. A still-voided game instead folds its reversal straight
  // into the running value (and says so in its note), which keeps this
  // chain honest without touching the walk.
  const nameOf = (id) => (getPlayer(id) || {}).name || 'Former player';
  const ins = db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  let running = baseline;
  let gameRows = 0;
  for (const g of games) {
    const mv = db.prepare('SELECT delta FROM game_moves WHERE game_id = ? AND player_id = ?').get(g.id, playerId);
    if (!mv) continue;
    const onA = [g.a1, g.a2].includes(playerId);
    const opp = onA ? [g.b1, g.b2] : [g.a1, g.a2];
    const sm = onA ? g.score_a : g.score_b;
    const so = onA ? g.score_b : g.score_a;
    let note = `Game vs ${nameOf(opp[0])} & ${nameOf(opp[1])} (${sm}–${so})`;
    const before = running;
    const after = round3(before + mv.delta);
    running = after;
    if (g.status === 'voided') {
      note += ' (later voided — rating change reversed)';
      running = before;
    }
    ins.run(playerId, g.id, 'game', before, after, note, g.created_at);
    gameRows++;
  }
  return gameRows;
}

app.post('/api/admin/merge-players', (req, res) => {
  const { playerId, phone, fromPlayerId } = req.body || {};
  const target = getPlayer(Number(playerId));
  if (!target || target.removed_at) return bad(res, 404, 'Player not found.');
  const digits = (s) => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!target.phone || digits(target.phone) !== digits(phone)) {
    return bad(res, 403, 'Phone number does not match that player card.');
  }
  const source = getPlayer(Number(fromPlayerId));
  if (!source) return bad(res, 404, 'Source player not found.');
  if (source.id === target.id) return bad(res, 400, 'Cannot merge a card into itself.');
  if (!source.removed_at) return bad(res, 400, 'The source card is not a removed card — nothing to restore from.');
  const gameCount = db.prepare('SELECT COUNT(*) AS n FROM games WHERE a1 = ? OR a2 = ? OR b1 = ? OR b2 = ?')
    .get(source.id, source.id, source.id, source.id).n;
  if (!gameCount) return bad(res, 400, 'That removed card has no games to restore.');
  const oldBaseline = source.baseline_ppbr;
  const crewIds = db.prepare('SELECT DISTINCT crew_id AS id FROM games WHERE crew_id IS NOT NULL AND (a1 = ? OR a2 = ? OR b1 = ? OR b2 = ?)')
    .all(source.id, source.id, source.id, source.id).map(r => r.id);
  tx(() => {
    db.prepare('UPDATE players SET baseline_ppbr = ?, official_dupr = ? WHERE id = ?')
      .run(oldBaseline, source.official_dupr, target.id);
    for (const col of ['a1', 'a2', 'b1', 'b2', 'submitted_by', 'voided_by']) {
      db.prepare(`UPDATE games SET ${col} = ? WHERE ${col} = ?`).run(target.id, source.id);
    }
    db.prepare('UPDATE game_moves SET player_id = ? WHERE player_id = ?').run(target.id, source.id);
    // Assigned courts follow the games onto the new card, so a format
    // sesh's rounds and standings name the same person its games do.
    for (const col of ['a1', 'a2', 'b1', 'b2']) {
      db.prepare(`UPDATE format_matches SET ${col} = ? WHERE ${col} = ?`).run(target.id, source.id);
    }
    db.prepare('UPDATE OR IGNORE format_sitouts SET player_id = ? WHERE player_id = ?').run(target.id, source.id);
    db.prepare('DELETE FROM format_sitouts WHERE player_id = ?').run(source.id);
    db.prepare('UPDATE OR IGNORE format_attendees SET player_id = ? WHERE player_id = ?').run(target.id, source.id);
    db.prepare('DELETE FROM format_attendees WHERE player_id = ?').run(source.id);
    db.prepare('DELETE FROM rating_history WHERE player_id = ?').run(target.id);
    const ts = nowIso();
    for (const cid of crewIds) {
      db.prepare('INSERT OR IGNORE INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(cid, target.id, ts);
      // A restored crew-linked sesh puts them back on that crew too.
      const restored = db.prepare('SELECT source_crew_id FROM crews WHERE id = ?').get(cid);
      if (restored) addToSourceCrew(restored.source_crew_id, target.id, ts);
    }
  });
  recomputeAllRatings();
  const rebuilt = rebuildPlayerHistory(target.id, oldBaseline);
  const ts = nowIso();
  for (const cid of crewIds) {
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(cid, target.id, 'join', `${target.name}'s earlier games were restored onto this card`, ts);
  }
  res.json({ merged: true, gamesMoved: gameCount, gamesRebuilt: rebuilt, player: publicPlayer(getPlayer(target.id)) });
});

/* Set or fix the phone number on a player's card (admin). For cards made
   before quick-add collected a phone, or a mistyped number: the phone is
   the card's reclaim key, so this is how a phoneless card becomes
   reclaimable. Gated by the CALLER's own phone number, like recompute.
   The new number must not already belong to another active card —
   reclaim-by-phone has to stay unambiguous. */
app.post('/api/admin/set-phone', (req, res) => {
  const { playerId, phone, targetPlayerId, newPhone } = req.body || {};
  const caller = getPlayer(Number(playerId));
  if (!caller || caller.removed_at) return bad(res, 404, 'Player not found.');
  const digits = (s) => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!caller.phone || digits(caller.phone) !== digits(phone)) {
    return bad(res, 403, 'Phone number does not match that player card.');
  }
  const target = getPlayer(Number(targetPlayerId));
  if (!target) return bad(res, 404, 'Target player not found.');
  if (target.removed_at) return bad(res, 400, 'That card has been removed.');
  const np = digits(newPhone);
  if (np.length !== 10) return bad(res, 400, 'New phone number must be 10 digits.');
  const clash = db.prepare('SELECT id, phone FROM players WHERE removed_at IS NULL AND id != ?').all(target.id)
    .find(p => p.phone && digits(p.phone) === np);
  if (clash) return bad(res, 409, 'That phone number is already on another card.');
  db.prepare('UPDATE players SET phone = ? WHERE id = ?').run(np, target.id);
  res.json({ ok: true, player: publicPlayer(getPlayer(target.id)) });
});

/* ---------------- announcement + feedback (Larry, Dec 9, 2026) --------
 * One announcement at a time on everyone's Home screen, with a feedback
 * form attached. Posting a new announcement (phone-gated, like the other
 * admin endpoints) replaces the old one and shows for everyone again;
 * a dismissal rests 4 days client-side, then the banner returns as a
 * gentle reminder. Feedback is readable only through the gated list. */
function adminCaller(req, res) {
  const { playerId, phone } = req.body || {};
  const caller = getPlayer(Number(playerId));
  if (!caller || caller.removed_at) { bad(res, 404, 'Player not found.'); return null; }
  if (!caller.phone || phoneDigits(caller.phone) !== phoneDigits(phone)) {
    bad(res, 403, 'Phone number does not match that player card.');
    return null;
  }
  return caller;
}

/* The banner copy ROTATES every 3 days through this pool — always
 * funny, always on-theme (pickles, ninjas, belts, the daily awards).
 * Larry asked for fresh wording on a 3–4 day cycle (Dec 9, 2026). A
 * one-off admin announcement overrides the pool until it is 3 days old. */
const ANNOUNCEMENT_POOL = [
  "Thanks for using PPI — your rating's climbing, your knees are not, and somehow both are my fault. Got feedback, a bug, or a brilliant 5 AM idea? Send it my way. I read every one.",
  "🥷 A Pickle Ninja trains in silence. But feedback? Feedback he shouts from the rooftops. Tell me what's working and what's whiffing — the form's right here.",
  "Some of you are Big Dills. Some of you are One Pickle Short. All of you have opinions. Send them in — the good, the bad, and the 'that ball was IN.'",
  "Your belt says how many games you've survived. Your feedback says how this app survives. Drop me a note — ideas, bugs, wild suggestions welcome.",
  "P.I.M.P. stands for Player's Improvement Measure in Points. F.E.E.D.B.A.C.K. stands for… okay, nothing. Just send some.",
  "Nobody wants to be the L.I.M.P. Pickle. Not even this app. If something in PPI is limping, tell me and I'll get it fixed.",
  "Thanks for being in the pilot crew. You're basically pickleball beta testers with better tans. Complaints? Compliments? Send them — I can take it. Mostly.",
  "Got pickled 11–0? That's not a loss, that's market research. Tell me what the app should do next — the feedback form takes 30 seconds, unlike that game.",
];
const ANNOUNCE_ROTATE_MS = 3 * 86400000;

app.get('/api/announcement', (req, res) => {
  const row = db.prepare('SELECT id, text, created_at FROM announcements ORDER BY id DESC LIMIT 1').get();
  if (row && Date.now() - new Date(row.created_at).getTime() < ANNOUNCE_ROTATE_MS) {
    return res.json({ announcement: { id: row.id, text: row.text } });
  }
  const block = Math.floor(Date.now() / ANNOUNCE_ROTATE_MS);
  res.json({ announcement: { id: 'rot-' + block, text: ANNOUNCEMENT_POOL[block % ANNOUNCEMENT_POOL.length] } });
});

app.post('/api/admin/announcement', (req, res) => {
  const caller = adminCaller(req, res);
  if (!caller) return;
  const text = String((req.body || {}).text || '').trim();
  if (!text) return bad(res, 400, 'Announcement text is required.');
  if (text.length > 500) return bad(res, 400, 'Keep the announcement under 500 characters.');
  const info = db.prepare('INSERT INTO announcements (text, created_at) VALUES (?, ?)')
    .run(text, new Date().toISOString());
  res.json({ ok: true, announcement: { id: Number(info.lastInsertRowid), text } });
});

app.post('/api/feedback', (req, res) => {
  const { playerId, name, message } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const msg = String(message || '').trim();
  if (!msg) return bad(res, 400, 'Write a little something first.');
  if (msg.length > 2000) return bad(res, 400, 'Keep feedback under 2000 characters.');
  const nm = String(name || '').trim().slice(0, 80) || null;
  db.prepare('INSERT INTO feedback (player_id, name, message, created_at) VALUES (?, ?, ?, ?)')
    .run(p.id, nm, msg, new Date().toISOString());
  res.json({ ok: true });
});

app.post('/api/admin/feedback-list', (req, res) => {
  const caller = adminCaller(req, res);
  if (!caller) return;
  const rows = db.prepare(
    `SELECT f.id, f.name, f.message, f.created_at, p.name AS player_name
     FROM feedback f LEFT JOIN players p ON p.id = f.player_id
     ORDER BY f.id DESC LIMIT 100`).all();
  res.json({ feedback: rows });
});

/* ---------------- database backups (Larry, Dec 11, 2026) --------------
 * Daily verified SQLite copies live beside the DB on the persistent disk.
 * Downloads contain phones/photos, so unlike the pilot's phone-gated admin
 * endpoints these require PPBR_BACKUP_TOKEN (32+ chars) as a Bearer header.
 * Without that env var they are 404 — backups still run, nothing is exposed. */
function requireBackupToken(req, res) {
  const authorized = backupTokenAuthorized(req.get('authorization'));
  if (authorized === null) { bad(res, 404, 'Not found.'); return false; }
  if (!authorized) {
    res.set('WWW-Authenticate', 'Bearer');
    bad(res, 401, 'Unauthorized.');
    return false;
  }
  res.set('Cache-Control', 'no-store');
  return true;
}

app.get('/api/admin/backup/status', (req, res) => {
  if (!requireBackupToken(req, res)) return;
  backups.backupIfDue();
  res.json(backups.status());
});

// The daily offsite pull calls this first, so it never copies a copy that
// is almost a day old just because the boot/interval clock has not ticked.
app.post('/api/admin/backup', (req, res) => {
  if (!requireBackupToken(req, res)) return;
  if (!backups.createBackup()) return bad(res, 503, 'Backup failed; see server log.');
  res.status(201).json(backups.status());
});

app.get('/api/admin/backup/latest', (req, res) => {
  if (!requireBackupToken(req, res)) return;
  const backup = backups.backupIfDue();
  if (!backup) return bad(res, 503, 'No verified backup is available.');
  let bytes;
  try { bytes = fs.readFileSync(backup.path); } catch {
    return bad(res, 503, 'No verified backup is available.');
  }
  res.set({
    'Content-Type': 'application/vnd.sqlite3',
    'Content-Length': String(bytes.length),
    'Content-Disposition': `attachment; filename="${backup.name}"`,
    'X-Backup-Created-At': backup.createdAt.toISOString(),
    'X-Backup-SHA256': crypto.createHash('sha256').update(bytes).digest('hex'),
  });
  res.send(bytes);
});

/* ---------------- crew join / roster ---------------- */

/* Sesh lifecycle (Larry, Dec 10, 2026). A sesh is one outing, not a
   standing crew: enjoy the final stats, then it comes off everybody's
   page by itself. Games, PPI and game history are NEVER deleted.
   - Ended by hand ("This sesh is over"): over at ended_at, gone 24h later.
   - Scheduled and nobody closed it: over at the scheduled ends_at
     (game logging locks then), gone 24h after that.
   - Ad hoc and nobody closed it: there is no scheduled end, so it
     stays live/loggable during the window and disappears 24h after
     its last COUNTED game, or 24h after creation if no game counted.
     (Calling it "over" at the last game would block the next game.)
   - Format sesh with rounds under way (Larry, Dec 11, 2026): the
     scheduled end does NOT lock it. One long game should not strand a
     round, so a live format keeps accepting scores and new rounds
     until the organizer ends it; the 24-hour clock runs from that end.
     A format sesh whose rounds never started is over at the scheduled
     end like any other, and Open Play is unchanged.
   - Quick format sesh (Larry, Dec 11, 2026): its internal sessions row
     (is_quick) is rounds storage only, never a schedule. Before Round 1
     it is an ordinary ad hoc sesh — live, gone 24h after creation if
     nobody plays; rounds under way run until the organizer ends it,
     like any format; ended, final stats for 24h. No scheduled times
     ever leave the server for it.
   Regular crews have no lifecycle and never expire. All times UTC. */

/* The scheduled session behind a started sesh crew, if any, and whether
   it is a format sesh (anything but Open Play). */
const sessionForStartedCrew = (crewId) =>
  db.prepare('SELECT * FROM sessions WHERE started_crew_id = ?').get(crewId) || null;
const isFormatSession = (s) => !!s && s.game_format && s.game_format !== 'open_play';
const formatRoundsStarted = (sessionId) =>
  !!db.prepare('SELECT 1 FROM format_rounds WHERE session_id = ? LIMIT 1').get(sessionId);

function crewSeshLifecycle(crew, now = Date.now()) {
  if (!crew || crew.kind !== 'sesh') return null;
  const session = sessionForStartedCrew(crew.id);
  let overAt = null, basis = null;
  if (crew.ended_at) {
    overAt = basis = crew.ended_at;
  } else if (session && isFormatSession(session) && formatRoundsStarted(session.id)) {
    // Live until the organizer ends it, so it cannot expire out from
    // under a round still being played.
    basis = new Date(Math.max(now, new Date(session.ends_at).getTime())).toISOString();
  } else if (session && session.is_quick) {
    // Quick format, no round yet: ad hoc clock from creation, so an
    // abandoned one tidies itself away 24 hours later.
    basis = crew.created_at;
  } else if (session) {
    basis = session.ends_at;
    if (now >= new Date(session.ends_at).getTime()) overAt = session.ends_at;
  } else {
    const last = db.prepare(
      "SELECT MAX(created_at) AS at FROM games WHERE crew_id = ? AND status = 'counted'"
    ).get(crew.id);
    basis = (last && last.at) || crew.created_at;
  }
  const expiresAt = new Date(new Date(basis).getTime() + SESH_KEEP_MS).toISOString();
  return {
    seshStatus: now >= new Date(expiresAt).getTime() ? 'expired' : overAt ? 'over' : 'live',
    isOver: !!overAt,
    overAt,
    expiresAt,
    scheduledStartsAt: session && !session.is_quick ? session.starts_at : null,
    scheduledEndsAt: session && !session.is_quick ? session.ends_at : null,
  };
}

function sessionLifecycle(s, now = Date.now()) {
  if (s.cancelled_at) {
    return { seshStatus: 'cancelled', isOver: false, overAt: null, expiresAt: null };
  }
  const crew = s.started_crew_id
    ? db.prepare('SELECT * FROM crews WHERE id = ?').get(s.started_crew_id) : null;
  if (crew) {
    const life = crewSeshLifecycle(crew, now);
    return { seshStatus: life.seshStatus, isOver: life.isOver, overAt: life.overAt, expiresAt: life.expiresAt };
  }
  const overAt = now >= new Date(s.ends_at).getTime() ? s.ends_at : null;
  const expiresAt = new Date(new Date(s.ends_at).getTime() + SESH_KEEP_MS).toISOString();
  return {
    seshStatus: now >= new Date(expiresAt).getTime() ? 'expired' : overAt ? 'over' : 'pending',
    isOver: !!overAt, overAt, expiresAt,
  };
}

/* The crew a sesh is part of (Larry, Dec 11, 2026: crews are curated
   friend groups, a sesh is organized games, and one Create a sesh flow
   asks "Is this sesh part of a crew?" before Start now / Plan for
   later). One check for both halves of that flow so they can never
   drift: no crewId is a crew-less sesh, a given one must exist, must be
   a regular crew — a sesh is never another sesh's crew — and the
   creator must belong to it, whatever the phone offered. Returns
   { crew } (crew null when none was picked) or { httpError }. */
const crewIdGiven = (body) =>
  !(body.crewId === undefined || body.crewId === null || body.crewId === '');

function sourceCrewForCreate(body, p) {
  if (!crewIdGiven(body)) return { crew: null };
  const crewId = Number(body.crewId);
  const crew = Number.isInteger(crewId)
    ? db.prepare('SELECT * FROM crews WHERE id = ?').get(crewId) : null;
  if (!crew) return { httpError: [404, 'Crew not found.'] };
  if ((crew.kind || 'crew') !== 'crew') {
    return { httpError: [400, 'That is a sesh, not a crew — a sesh can only be part of a regular crew.'] };
  }
  const member = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?')
    .get(crew.id, p.id);
  if (!member) return { httpError: [403, 'You are not a member of that crew.'] };
  return { crew };
}

/* A sesh's source crew for display and for preloading who's-here:
   { id, name, members } with the crew's CURRENT active members —
   its creator first when they are still in it, then by name — through
   publicPlayer, so no phone number ever rides along. Nobody here is
   on the sesh roster by virtue of this list; the phone shows them
   unchecked until they are tapped in. Null for a regular crew, a
   crew-less sesh, and a sesh whose crew has since been deleted. */
function sourceCrewView(crew) {
  if (!crew || !crew.source_crew_id) return null;
  const src = db.prepare('SELECT * FROM crews WHERE id = ?').get(crew.source_crew_id);
  if (!src) return null;
  const members = db.prepare(
    `SELECT p.* FROM players p JOIN crew_members m ON m.player_id = p.id
     WHERE m.crew_id = ? AND p.removed_at IS NULL
     ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, p.name ASC, p.id ASC`
  ).all(src.id, src.created_by).map(publicPlayer);
  return { id: src.id, name: src.name, members };
}

/* An outsider who accepts a crew-linked sesh joins the crew too (Larry,
   Dec 11, 2026: "if someone creates a sesh, links it to a crew and
   invites someone from outside the crew that's fine. If they accept
   they are included in the sesh and now on the crew roster"). One
   idempotent helper for every way in — I'm in on a planned sesh
   (confirmed OR waitlisted: they accepted either way, and a later
   promotion changes nothing), a walk-up dealt into a format round,
   being added to the sesh, or joining it by code — so no path can
   forget the roster and none can duplicate it. Declining never calls
   this, and leaving the sesh later never undoes it: they are on the
   roster until they leave the crew itself. A removed card, a missing
   crew, and a link that is not a regular crew are all a quiet no-op.
   Callers run this inside their own transaction. */
function addToSourceCrew(sourceCrewId, playerId, ts = nowIso()) {
  if (!sourceCrewId) return false;
  const pl = getPlayer(playerId);
  if (!pl || pl.removed_at) return false;
  const src = db.prepare('SELECT * FROM crews WHERE id = ?').get(sourceCrewId);
  if (!src || (src.kind || 'crew') !== 'crew') return false;
  const info = db.prepare(
    'INSERT OR IGNORE INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)'
  ).run(src.id, pl.id, ts);
  if (Number(info.changes) > 0) {
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(src.id, pl.id, 'join', `${pl.name} joined ${src.name} through a sesh`, ts);
    return true;
  }
  return false;
}

/* Crew / sesh admin controls (Larry, Dec 11, 2026). The admin is the
   janitor, not the gatekeeper: rename, tidy the roster, reset a code
   that was forwarded too far, edit a sesh before it starts. Nobody
   approves members, edits a rating, or deletes somebody else's game,
   and any member can still invite — an invite from a current member
   joins instantly, exactly as before.
   Roles: crews.admin_player_id (creator backfilled; a regular crew can
   be transferred without rewriting who started it) plus co-admins on
   regular-crew memberships. Co-admins do the day-to-day work; only the
   admin names co-admins, transfers the crew, or deletes it. A sesh has
   its organizer alone. Every endpoint re-checks the role here on the
   server — the phone only decides whether to show the dropdown. */
const crewAdminId = (crew) => (crew && crew.admin_player_id) || null; // no creator fallback: a sole admin who left stays gone
function crewRole(crew, playerId) {
  if (!crew || !playerId) return null;
  const member = db.prepare('SELECT * FROM crew_members WHERE crew_id = ? AND player_id = ?')
    .get(crew.id, playerId);
  if (!member) return null;
  if (crewAdminId(crew) === playerId) return 'admin';
  if ((crew.kind || 'crew') === 'crew' && member.is_co_admin === 1) return 'co-admin';
  return 'member';
}
const isCrewAdminRole = (role) => role === 'admin' || role === 'co-admin';

/* Shared admin-endpoint context: crew, caller and their role, or the
   HTTP error. Membership is required even for the admin, so a stale
   card can never run a crew it is no longer in. */
function crewAdminContext(req, { adminOnly = false } = {}) {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return { httpError: [404, 'Crew not found.'] };
  const p = getPlayer(Number((req.body || {}).playerId));
  if (!p || p.removed_at) return { httpError: [404, 'Player not found.'] };
  const role = crewRole(crew, p.id);
  const noun = crew.kind === 'sesh' ? 'sesh' : 'crew';
  if (!role) return { httpError: [403, `You are not a member of this ${noun}.`] };
  if (adminOnly && role !== 'admin') {
    return { httpError: [403, crew.kind === 'sesh'
      ? 'Only the organizer can do that.' : 'Only the crew admin can do that.'] };
  }
  if (!adminOnly && !isCrewAdminRole(role)) {
    return { httpError: [403, crew.kind === 'sesh'
      ? 'Only the organizer can do that.' : 'Only a crew admin or co-admin can do that.'] };
  }
  return { crew, p, role };
}

/* What the Admin dropdown needs, and ONLY for an admin/co-admin viewer:
   everybody else's crew detail carries no admin block at all. */
function crewAdminView(crew, viewerId) {
  const role = crewRole(crew, viewerId);
  if (!isCrewAdminRole(role)) return null;
  const session = crew.kind === 'sesh' ? sessionForStartedCrew(crew.id) : null;
  return {
    role,
    adminPlayerId: crewAdminId(crew),
    coAdminIds: db.prepare(
      'SELECT player_id FROM crew_members WHERE crew_id = ? AND is_co_admin = 1 ORDER BY joined_at ASC, player_id ASC'
    ).all(crew.id).map(r => r.player_id),
    gameCount: db.prepare('SELECT COUNT(*) AS n FROM games WHERE crew_id = ?').get(crew.id).n,
    // A format sesh's courts can be fixed until Round 1 is drawn.
    courtCount: session ? session.court_count : null,
    canEditCourts: !!(session && isFormatSession(session) && !formatRoundsStarted(session.id)),
    // Organizer only (this whole block is): a started scheduled sesh
    // manages sign-ups/waitlist on its invite page.
    sessionToken: session && !session.is_quick ? session.token : null,
  };
}

const crewActivity = (crewId, playerId, detail, ts = nowIso()) =>
  db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(crewId, playerId, 'join', detail, ts);

/* A game (counted or voided) in this crew involving the player — the
   line a sesh roster tidy-up never crosses. */
const playerHasCrewGame = (crewId, playerId) => !!db.prepare(
  'SELECT 1 FROM games WHERE crew_id = ? AND (a1 = ? OR a2 = ? OR b1 = ? OR b2 = ?) LIMIT 1'
).get(crewId, playerId, playerId, playerId, playerId);

/* Card self-removal: a regular crew is never left admin-less while
   people are still in it. The earliest co-admin takes over, else the
   longest-standing active member; an empty crew simply has no admin.
   Run inside the deletion transaction, before memberships go. */
function succeedCrewAdmins(playerId) {
  const crews = db.prepare(
    "SELECT * FROM crews WHERE COALESCE(kind, 'crew') = 'crew' AND admin_player_id = ?"
  ).all(playerId);
  for (const crew of crews) {
    const next = db.prepare(
      `SELECT m.player_id FROM crew_members m JOIN players p ON p.id = m.player_id
       WHERE m.crew_id = ? AND m.player_id <> ? AND p.removed_at IS NULL
       ORDER BY m.is_co_admin DESC, m.joined_at ASC, m.player_id ASC LIMIT 1`
    ).get(crew.id, playerId);
    db.prepare('UPDATE crews SET admin_player_id = ? WHERE id = ?')
      .run(next ? next.player_id : null, crew.id);
    if (next) {
      db.prepare('UPDATE crew_members SET is_co_admin = 0 WHERE crew_id = ? AND player_id = ?')
        .run(crew.id, next.player_id);
    }
  }
}

/* A player's crews, with kind (crew | sesh), creator and member count —
   powers the stacked Crew tab and the Log game picker. A sesh this
   player removed from their own page, and any sesh past its 24-hour
   window, is excluded here on the server; regular crews always stay. */
function playerCrews(playerId) {
  return db.prepare(`SELECT c.*, c.join_code AS joinCode, c.created_by AS createdBy, c.ended_at AS endedAt,
      c.created_at AS createdAt, c.show_awards AS showAwards, m.show_awards AS myShowAwards, m.repped AS repped,
      src.id AS sourceCrewId, src.name AS sourceCrewName,
      (SELECT COUNT(*) FROM crew_members mm WHERE mm.crew_id = c.id) AS memberCount
    FROM crews c JOIN crew_members m ON m.crew_id = c.id
    LEFT JOIN crews src ON src.id = c.source_crew_id
    WHERE m.player_id = ? AND m.hidden_at IS NULL ORDER BY c.id`).all(playerId)
    .map(c => {
      const life = crewSeshLifecycle(c);
      const session = c.kind === 'sesh' ? sessionForStartedCrew(c.id) : null;
      return {
        id: c.id, name: c.name, joinCode: c.joinCode, kind: c.kind,
        createdBy: c.createdBy, endedAt: c.endedAt, createdAt: c.createdAt,
        showAwards: c.showAwards !== 0, myShowAwards: c.myShowAwards !== 0,
        repped: c.repped === 1 && c.kind !== 'sesh',
        memberCount: c.memberCount,
        // The regular crew this sesh is part of, so a list can label it.
        // Nulls for a crew, a crew-less sesh, and a since-deleted crew
        // (the LEFT JOIN, not the stored id, is what is reported).
        sourceCrewId: c.sourceCrewId || null,
        sourceCrewName: c.sourceCrewName || null,
        // So a list or picker can tell an assigned-rounds sesh from one
        // where games are logged by hand. Null for crews and ad hoc seshes.
        gameFormat: session ? session.game_format : null,
        formatLabel: session ? (FORMAT_LABELS[session.game_format] || null) : null,
        ...(life || { seshStatus: null, isOver: false, overAt: null, expiresAt: null,
          scheduledStartsAt: null, scheduledEndsAt: null }),
      };
    })
    .filter(c => c.seshStatus !== 'expired');
}

/* The sesh(es) a player is in RIGHT NOW (Larry, Dec 11, 2026: the big
   Log game button should take them directly to the sesh they are
   currently in). Built from playerCrews, so membership, hidden-from-
   my-page and expiry are already honoured. "Live" alone is too loose
   for a direct jump, though: Larry's solo "Test" sesh was live and
   hijacked Log game the same day. Current FOR LOGGING means one of:
   - format rounds actually under way (including past a scheduled end);
   - a scheduled sesh inside its window, from the one-hour auto-start
     lead through its scheduled end (a manual start days early is not
     "right now");
   - an immediate Open Play sesh with at least four active members and
     activity in the last eight hours (creation or a counted game).
   An unstarted quick format, a solo/empty sesh, and a stale ad hoc
   sesh stay in the normal picker; they just never grab the button.
   Future, over, cancelled and expired seshes are never here. Most
   recently started/created first. */
const CURRENT_OPEN_SESH_MS = 8 * 60 * 60 * 1000;
function isCurrentForLog(c, now = Date.now()) {
  if (c.kind !== 'sesh' || c.seshStatus !== 'live') return false;
  const session = sessionForStartedCrew(c.id);
  if (session && isFormatSession(session) && formatRoundsStarted(session.id)) return true;
  if (session && !session.is_quick) {
    return now >= new Date(session.starts_at).getTime() - SESSION_AUTO_START_LEAD_MS &&
      now < new Date(session.ends_at).getTime();
  }
  if (session) return false; // quick format, no round drawn yet
  const active = db.prepare(
    `SELECT COUNT(*) AS n FROM crew_members m JOIN players p ON p.id = m.player_id
     WHERE m.crew_id = ? AND p.removed_at IS NULL`).get(c.id).n;
  if (active < 4) return false;
  const last = db.prepare(
    "SELECT MAX(created_at) AS at FROM games WHERE crew_id = ? AND status = 'counted'").get(c.id);
  const basis = Math.max(new Date(c.createdAt).getTime(),
    last && last.at ? new Date(last.at).getTime() : 0);
  return now - basis <= CURRENT_OPEN_SESH_MS;
}
function currentSeshes(crews) {
  return (crews || [])
    .filter(c => isCurrentForLog(c))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id - a.id);
}

/* Over or expired, by the one lifecycle above — so a format sesh with
   rounds under way still takes sign-ups and waitlist promotions past
   its scheduled end, and everything else locks exactly when it did. */
function sessionIsFinished(s) {
  const life = sessionLifecycle(s);
  return life.isOver || life.seshStatus === 'expired';
}

/* Who a scheduled sesh is in front of, and how (Larry, Dec 11, 2026:
   inviting a crew means everyone in that crew sees the sesh in the app
   with I'm in / I'm out right there, no text required). Nobody is
   auto-signed-up: first come, first in, the rest waitlist, exactly
   like a link sign-up — and a forwarded link can still grab an open
   spot for somebody outside the crew. Only crew members see it in the
   app without the link. Declining takes it off your pages, as always,
   and so does removing an over sesh from your own page. */
function sessionAudience(s, playerId) {
  const signup = db.prepare(
    'SELECT * FROM session_signups WHERE session_id = ? AND player_id = ?').get(s.id, playerId) || null;
  const invitedCrewMember = !!(s.crew_id && db.prepare(
    'SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(s.crew_id, playerId));
  const startedCrew = s.started_crew_id
    ? db.prepare('SELECT * FROM crews WHERE id = ?').get(s.started_crew_id) || null : null;
  const startedMembership = startedCrew ? db.prepare(
    'SELECT * FROM crew_members WHERE crew_id = ? AND player_id = ?').get(startedCrew.id, playerId) : null;
  return {
    signup,
    status: signup ? signup.status : null,
    isOrganizer: s.created_by === playerId,
    invitedCrewMember,
    startedCrew,
    hidden: !!(signup && signup.hidden_at) || !!(startedMembership && startedMembership.hidden_at),
  };
}

/* Every uncancelled session that could be in front of a player: theirs,
   one they signed up for, or one their crew was invited to. Callers
   apply their own lifecycle and RSVP rules on top. */
function playerSessionCandidates(playerId) {
  return db.prepare(
    `SELECT s.* FROM sessions s
     WHERE s.cancelled_at IS NULL AND s.is_quick = 0
       AND (s.created_by = ?
         OR EXISTS (SELECT 1 FROM session_signups su
                    WHERE su.session_id = s.id AND su.player_id = ?)
         OR EXISTS (SELECT 1 FROM crew_members m
                    WHERE m.crew_id = s.crew_id AND m.player_id = ?))
     ORDER BY s.starts_at ASC, s.id ASC`
  ).all(playerId, playerId, playerId);
}

/* Scheduled seshes for the top of the Crew tab that are NOT already
   represented by a started Quick Pickle Sesh crew: ones the player
   hosts or is confirmed in, plus a never-started sesh still inside its
   24-hour over window, plus — since Dec 11 — a sesh their crew was
   invited to that they have not answered (or are waitlisted for), so
   the RSVP is right there. An invited player who is not confirmed
   keeps seeing it after it goes live, because they are not on the
   started sesh's roster and nothing else represents it for them; a
   confirmed player's one and only entry is the started crew row, so
   nobody ever sees the same sesh twice. Declined, cancelled, expired
   and removed-from-my-page seshes stay gone. */
function playerSeshSessions(playerId) {
  return playerSessionCandidates(playerId)
    .filter(s => {
      const life = sessionLifecycle(s);
      if (life.seshStatus === 'expired' || life.seshStatus === 'cancelled') return false;
      const a = sessionAudience(s, playerId);
      if (a.hidden || a.status === 'declined') return false;
      if (a.isOrganizer || a.status === 'confirmed') return !a.startedCrew;
      if (a.invitedCrewMember) return !life.isOver;
      return false; // a waitlisted outsider: Home shows it, the Crew tab never has
    })
    .map(s => sessionView(s, playerId));
}

/* Game-format choices, read one way for a scheduled sesh and a Quick
   Pickle Sesh (Larry, Dec 11, 2026) so the two can never drift: Open
   Play is the default, King needs 2+ courts, the podium toggle belongs
   to the formats and defaults ON, the rounds target is soft. Format
   games always move PPI and matchups never use PPI, so neither is a
   choice any endpoint accepts. Returns the options, or { error }. */
function parseGameFormatOptions(body) {
  const gameFormat = body.gameFormat === undefined || body.gameFormat === null || body.gameFormat === ''
    ? 'open_play' : body.gameFormat;
  if (!GAME_FORMATS.includes(gameFormat)) {
    return { error: 'Pick a game format: Open Play, Round Robin, Popcorn, or King of the Court.' };
  }
  const courtCount = body.courtCount === undefined || body.courtCount === null || body.courtCount === ''
    ? 2 : Number(body.courtCount);
  if (!Number.isInteger(courtCount) || courtCount < 1 || courtCount > 16) {
    return { error: 'Courts must be a whole number between 1 and 16.' };
  }
  if (gameFormat === 'king_of_court' && courtCount < 2) {
    return { error: 'King of the Court needs at least 2 courts.' };
  }
  if (body.showPodium !== undefined && typeof body.showPodium !== 'boolean') {
    return { error: 'Show podium must be true or false.' };
  }
  const roundsTarget = body.roundsTarget === undefined || body.roundsTarget === null || body.roundsTarget === ''
    ? 6 : Number(body.roundsTarget);
  if (!Number.isInteger(roundsTarget) || roundsTarget < 1 || roundsTarget > 30) {
    return { error: 'Rounds must be a whole number between 1 and 30.' };
  }
  return {
    gameFormat, courtCount, roundsTarget,
    showPodium: body.showPodium === undefined ? 1 : (body.showPodium ? 1 : 0),
  };
}

/* A sessions token nobody else holds — quick rows included, even though
   their token is never shown or accepted anywhere. */
function uniqueSessionToken() {
  for (let i = 0; i < 8; i++) {
    const cand = crypto.randomBytes(32).toString('base64url');
    if (!db.prepare('SELECT 1 FROM sessions WHERE token = ?').get(cand)) return cand;
  }
  return null;
}

/* A unique shareable join code from a crew/sesh name ("OCOTILLO-CREW-K7QX"),
   or null after a dozen collisions. Shared by crew creation and by a
   scheduled session converting into a Quick Pickle Sesh. */
function uniqueCrewJoinCode(name) {
  const base = (String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16) || 'CREW');
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 12; i++) {
    const suffix = Array.from({ length: 4 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
    const cand = `${base}-${suffix}`;
    if (!db.prepare('SELECT 1 FROM crews WHERE join_code = ?').get(cand)) return cand;
  }
  return null;
}

/* Create a crew or a Quick Pickle Sesh. Anyone with a player card can create
   one; the creator is its first member and gets a unique join code to share.
   A player's ONE PPBR lives on their player record, so it follows them into
   every crew and sesh automatically. */
app.post('/api/crews', (req, res) => {
  const body = req.body || {};
  const { playerId, name, kind, showAwards } = body;
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  if (showAwards !== undefined && typeof showAwards !== 'boolean') {
    return bad(res, 400, 'Show awards must be true or false.');
  }
  const k = kind === 'sesh' ? 'sesh' : 'crew';
  // A Quick Pickle Sesh picks a game format too (Larry, Dec 11, 2026):
  // same cards, same rules as a planned sesh, just starting right now.
  // A standing crew has no format — its games are logged by hand.
  const fmt = parseGameFormatOptions(body);
  if (fmt.error) return bad(res, 400, fmt.error);
  if (k === 'crew' && fmt.gameFormat !== 'open_play') {
    return bad(res, 400, 'Game formats belong to a sesh — a standing crew logs games by hand.');
  }
  // Start now, part of a crew (Larry, Dec 11, 2026): the sesh remembers
  // its regular crew, but nobody is auto-added — the creator is its only
  // member and who's-here preloads the crew unchecked, so the roster is
  // who actually showed up. A crew is never part of another crew.
  if (k === 'crew' && crewIdGiven(body)) {
    return bad(res, 400, 'Only a sesh can be part of a crew — a crew stands on its own.');
  }
  const source = sourceCrewForCreate(body, p);
  if (source.httpError) return bad(res, source.httpError[0], source.httpError[1]);
  const sourceCrew = source.crew;
  // Same show/hide choice for a regular crew and a Quick Pickle Sesh
  // (Larry, Dec 10, 2026); omitted defaults ON.
  const crewShowAwards = showAwards === undefined ? 1 : (showAwards ? 1 : 0);
  let clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (k === 'crew' && clean.length < 2) return bad(res, 400, 'Give your crew a name (at least 2 characters).');
  // Crew names cap at 18 (Larry, Dec 11, 2026) so Crews Reppin chips
  // stay clean on a card. New regular crews only: existing crews are
  // grandfathered exactly as named, and sesh names are unchanged.
  if (k === 'crew' && [...clean].length > 18) {
    return bad(res, 400, 'Crew names are 18 characters max — shorten it a little.');
  }
  if (clean.length > 48) clean = clean.slice(0, 48);
  if (!clean) {
    const label = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Phoenix', month: 'short', day: 'numeric' }).format(new Date());
    clean = `Quick Pickle Sesh — ${label}`;
  }
  const code = uniqueCrewJoinCode(clean);
  if (!code) return bad(res, 500, 'Could not create a join code — try again.');
  const ts = nowIso();
  const crewId = tx(() => {
    const info = db.prepare('INSERT INTO crews (name, join_code, created_at, created_by, kind, show_awards, source_crew_id, admin_player_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(clean, code, ts, p.id, k, crewShowAwards, sourceCrew ? sourceCrew.id : null, p.id);
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(id, p.id, ts);
    if (k === 'sesh' && fmt.gameFormat !== 'open_play') {
      // Rounds storage only (see lib/db.js): no sign-ups, no spots, no
      // schedule, a token that never leaves the server. The sesh crew
      // above is the whole user-facing thing, live right now. Its crew
      // and awards choice ride along so the row agrees with the sesh;
      // is_quick still keeps it off every scheduled surface, crew or not.
      const token = uniqueSessionToken();
      if (!token) throw new Error('session token collision');
      db.prepare(
        `INSERT INTO sessions (token, title, location, note, starts_at, ends_at, timezone,
           spots, courts_reserved, crew_id, created_by, started_crew_id, created_at,
           game_format, court_count, show_podium, rounds_target, is_quick, show_awards)
         VALUES (?, ?, '', '', ?, ?, 'America/Phoenix', 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(token, clean, ts, ts, sourceCrew ? sourceCrew.id : null, p.id, id, ts,
        fmt.gameFormat, fmt.courtCount, fmt.showPodium, fmt.roundsTarget, crewShowAwards);
    }
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, p.id, 'join', k === 'sesh'
        ? `${p.name} started this Quick Pickle Sesh${fmt.gameFormat !== 'open_play' ? ` — ${FORMAT_LABELS[fmt.gameFormat]}` : ''}`
        : `${p.name} created ${clean}`, ts);
    return id;
  });
  const crews = playerCrews(p.id);
  res.status(201).json({ crew: crews.find(c => c.id === crewId), crews });
});

/* Awards visibility for a regular crew or a Quick Pickle Sesh. This is
   display only: games still count and the crew-detail API still computes
   every award (daily cards, history, and a sesh's breakdown), so turning a
   setting back on brings the same awards straight back. The group-wide
   choice belongs to the admin/co-admins (the organizer for a sesh);
   the personal choice belongs
   to each current member and affects only their screen. */
function awardsSettingContext(req, res) {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) { bad(res, 404, 'Crew not found.'); return null; }
  const { playerId, showAwards } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) { bad(res, 404, 'Player not found.'); return null; }
  if (typeof showAwards !== 'boolean') { bad(res, 400, 'Show awards must be true or false.'); return null; }
  const member = db.prepare('SELECT * FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, p.id);
  return { crew, p, showAwards, member };
}

app.post('/api/crews/:id/awards-setting', (req, res) => {
  const ctx = awardsSettingContext(req, res);
  if (!ctx) return;
  const { crew, p, showAwards, member } = ctx;
  const noun = crew.kind === 'sesh' ? 'sesh' : 'crew';
  if (!member) return bad(res, 403, `You are not a member of this ${noun}.`);
  if (!isCrewAdminRole(crewRole(crew, p.id))) {
    return bad(res, 403, noun === 'sesh'
      ? 'Only the organizer can change awards for the whole sesh.'
      : 'Only a crew admin or co-admin can change awards for the whole crew.');
  }
  tx(() => {
    db.prepare('UPDATE crews SET show_awards = ? WHERE id = ?').run(showAwards ? 1 : 0, crew.id);
    // A sesh's session row (planned or internal) carries the same
    // choice, so no surface reports the one it was created with.
    db.prepare('UPDATE sessions SET show_awards = ? WHERE started_crew_id = ?')
      .run(showAwards ? 1 : 0, crew.id);
  });
  res.json({ crewId: crew.id, showAwards, crews: playerCrews(p.id) });
});

app.post('/api/crews/:id/my-awards-setting', (req, res) => {
  const ctx = awardsSettingContext(req, res);
  if (!ctx) return;
  const { crew, p, showAwards, member } = ctx;
  if (!member) return bad(res, 403, `You are not a member of this ${crew.kind === 'sesh' ? 'sesh' : 'crew'}.`);
  db.prepare('UPDATE crew_members SET show_awards = ? WHERE crew_id = ? AND player_id = ?')
    .run(showAwards ? 1 : 0, crew.id, p.id);
  res.json({ crewId: crew.id, myShowAwards: showAwards, crews: playerCrews(p.id) });
});

/* Rep this crew on my card (Larry, Dec 11, 2026): a member picks up
   to three regular crews to show under the Joined date. Touching the
   toggle is a choice — from here nothing is auto-added or refilled,
   even if they clear all three. A full card refuses a fourth with a
   plain message instead of silently dropping somebody. */
app.post('/api/crews/:id/rep', (req, res) => {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const { playerId, repped } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  if (typeof repped !== 'boolean') return bad(res, 400, 'Repped must be true or false.');
  if ((crew.kind || 'crew') !== 'crew') {
    return bad(res, 400, 'Only a regular crew can go on your card — seshes are the games, crews are who you rep.');
  }
  const member = db.prepare('SELECT * FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, p.id);
  if (!member) return bad(res, 403, 'You are not a member of this crew.');
  if (repped && member.repped !== 1 && reppedCrewsFor(p.id).length >= 3) {
    return bad(res, 400, 'Your card already reps 3 crews — unselect one first, then rep this one.');
  }
  tx(() => {
    db.prepare('UPDATE crew_members SET repped = ? WHERE crew_id = ? AND player_id = ?')
      .run(repped ? 1 : 0, crew.id, p.id);
    db.prepare('UPDATE players SET rep_choice_made = 1 WHERE id = ?').run(p.id);
  });
  res.json({ crewId: crew.id, repped, reppedCrews: reppedCrewsFor(p.id),
    player: publicPlayer(getPlayer(p.id)), crews: playerCrews(p.id) });
});

/* "This sesh is over" (Larry, Dec 10, 2026; organizer/creator only).
   The sesh's games and awards stay as the final breakdown; no new
   games can be logged in it, and it leaves everybody's page 24 hours
   later unless they remove it from their own page first. */
app.post('/api/crews/:id/end', (req, res) => {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const { playerId } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  if (crew.kind !== 'sesh') return bad(res, 400, 'Only a Quick Pickle Sesh can be ended — regular crews keep going.');
  if (crew.ended_at) return bad(res, 400, 'This sesh has already ended.');
  if (crewRole(crew, p.id) !== 'admin') return bad(res, 403, 'Only the organizer can end this sesh.');
  const life = crewSeshLifecycle(crew);
  if (life.isOver || life.seshStatus === 'expired') return bad(res, 400, 'This sesh is already over.');
  const ts = nowIso();
  tx(() => {
    db.prepare('UPDATE crews SET ended_at = ? WHERE id = ?').run(ts, crew.id);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, p.id, 'join', `${p.name} ended the sesh — final breakdown is locked in`, ts);
  });
  res.json({ ended: true, endedAt: ts });
});

/* "Remove from my page" (Larry, Dec 10, 2026): after a sesh is over,
   any member can take it off their OWN Crew page and Log game picker
   right away. Persisted on their membership; everybody else, the
   games, PPI and history are untouched. */
app.post('/api/crews/:id/remove-from-my-page', (req, res) => {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const p = getPlayer(Number((req.body || {}).playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  if (crew.kind !== 'sesh') return bad(res, 400, 'Regular crews stay on your page — leave the crew instead.');
  const member = db.prepare('SELECT * FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, p.id);
  if (!member) return bad(res, 403, 'You are not a member of this sesh.');
  const life = crewSeshLifecycle(crew);
  if (!life.isOver && life.seshStatus !== 'expired') {
    return bad(res, 400, 'This sesh is still going — it can come off your page once it is over.');
  }
  if (!member.hidden_at) {
    db.prepare('UPDATE crew_members SET hidden_at = ? WHERE crew_id = ? AND player_id = ?')
      .run(nowIso(), crew.id, p.id);
  }
  res.json({ removed: true, crews: playerCrews(p.id), seshSessions: playerSeshSessions(p.id) });
});

/* Delete a crew or sesh outright: only its admin (never a co-admin), and only while it has
   no games logged — a crew with games is part of the other players'
   records, so it stays (a sesh can be ended instead). Built for clearing
   out test crews. */
app.delete('/api/crews/:id', (req, res) => {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const { playerId } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  if (crewRole(crew, p.id) !== 'admin') return bad(res, 403, crew.kind === 'sesh' ? 'Only the organizer can delete this sesh.' : 'Only the crew admin can delete this crew.');
  const gameCount = db.prepare('SELECT COUNT(*) AS n FROM games WHERE crew_id = ?').get(crew.id).n;
  if (gameCount > 0) return bad(res, 400, "This crew has games logged in it, so it can't be deleted — those games are part of the other players' records.");
  tx(() => {
    // A format sesh with rounds drawn but no score entered has no games,
    // so it can still be deleted: its roster and rounds go with it, and
    // the session below is unlinked to start fresh. Once any court has
    // a score there IS a game, and the check above keeps the crew.
    const started = sessionForStartedCrew(crew.id);
    if (started) {
      const rounds = db.prepare('SELECT id FROM format_rounds WHERE session_id = ?').all(started.id);
      for (const r of rounds) {
        db.prepare('DELETE FROM format_sitouts WHERE round_id = ?').run(r.id);
        db.prepare('DELETE FROM format_matches WHERE round_id = ?').run(r.id);
      }
      db.prepare('DELETE FROM format_rounds WHERE session_id = ?').run(started.id);
      db.prepare('DELETE FROM format_attendees WHERE session_id = ?').run(started.id);
    }
    // A quick format sesh's internal row is only its rounds storage, so
    // it goes with the crew — never an orphan. A scheduled session must
    // never block the deletion: unlink it from this crew (and, if this
    // was the sesh it started, let it start fresh).
    if (started && started.is_quick) {
      db.prepare('DELETE FROM session_signups WHERE session_id = ?').run(started.id);
      db.prepare('DELETE FROM sessions WHERE id = ?').run(started.id);
    }
    db.prepare('UPDATE sessions SET crew_id = NULL WHERE crew_id = ?').run(crew.id);
    db.prepare('UPDATE sessions SET started_crew_id = NULL WHERE started_crew_id = ?').run(crew.id);
    // Seshes that were part of a deleted crew keep their games and simply
    // stop naming it — and the link must go first either way, or the
    // foreign key would block the deletion below.
    db.prepare('UPDATE crews SET source_crew_id = NULL WHERE source_crew_id = ?').run(crew.id);
    db.prepare('DELETE FROM activity WHERE crew_id = ?').run(crew.id);
    db.prepare('DELETE FROM checkins WHERE crew_id = ?').run(crew.id);
    db.prepare('DELETE FROM crew_members WHERE crew_id = ?').run(crew.id);
    db.prepare('DELETE FROM crews WHERE id = ?').run(crew.id);
  });
  res.json({ deleted: true });
});

/* Leave a crew or sesh: drops it from the player's list and roster. Games
   already logged there stay in the record and nobody's PPI moves — the
   same philosophy as removing your card. Rejoin anytime via the join
   code/link, or by being re-added from another shared crew. */
app.post('/api/crews/:id/leave', (req, res) => {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const { playerId } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const member = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, p.id);
  if (!member) return bad(res, 400, "You're not a member of this crew.");
  // Admin leaving (Dec 11, 2026): a crew with people in it is never
  // stranded — hand it over first. A sole admin may walk away (the
  // crew is empty and admin-less), and a co-admin may always leave,
  // role and all. A live sesh keeps its organizer until it is over.
  if (crewRole(crew, p.id) === 'admin') {
    if (crew.kind === 'sesh') {
      const life = crewSeshLifecycle(crew);
      if (life && !life.isOver && life.seshStatus !== 'expired') {
        return bad(res, 400, 'You organized this sesh, so you can\'t leave it while it is live — end it instead.');
      }
    } else {
      const others = db.prepare(
        `SELECT COUNT(*) AS n FROM crew_members m JOIN players x ON x.id = m.player_id
         WHERE m.crew_id = ? AND m.player_id <> ? AND x.removed_at IS NULL`).get(crew.id, p.id).n;
      if (others > 0) {
        return bad(res, 400, 'You are the crew admin — transfer the crew to somebody else first, then you can leave.');
      }
    }
  }
  tx(() => {
    if (crewAdminId(crew) === p.id) {
      db.prepare('UPDATE crews SET admin_player_id = NULL WHERE id = ?').run(crew.id);
    }
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, p.id, 'join', `${p.name} left the ${crew.kind === 'sesh' ? 'sesh' : 'crew'}`, nowIso());
    db.prepare('DELETE FROM crew_members WHERE crew_id = ? AND player_id = ?').run(crew.id, p.id);
  });
  res.json({ left: true, crews: playerCrews(p.id) });
});

app.post('/api/crews/join', (req, res) => {
  const { playerId, code } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  if (!code || !String(code).trim()) return bad(res, 400, 'Enter a crew join code.');
  const crew = db.prepare('SELECT * FROM crews WHERE UPPER(join_code) = UPPER(?)').get(String(code).trim());
  if (!crew) return bad(res, 404, "That join code doesn't match a crew. Check it and try again.");
  const existing = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, p.id);
  if (existing) {
    // Already in a crew-linked sesh: the crew roster still catches up.
    addToSourceCrew(crew.source_crew_id, p.id);
    return res.json({ crew: { id: crew.id, name: crew.name, joinCode: crew.join_code }, alreadyMember: true });
  }
  const ts = nowIso();
  tx(() => {
    db.prepare('INSERT INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(crew.id, p.id, ts);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, p.id, 'join', `${p.name} joined ${crew.name}`, ts);
    // A crew-linked sesh's code is an acceptance too: on the crew roster.
    addToSourceCrew(crew.source_crew_id, p.id, ts);
  });
  res.status(201).json({ crew: { id: crew.id, name: crew.name, joinCode: crew.join_code }, alreadyMember: false });
});

/* ---- Admin controls (Larry, Dec 11, 2026) ----
   Under one collapsed dropdown on the phone, enforced here. Rename,
   remove a member, reset the join code, name co-admins, transfer a
   crew, fix a format sesh's courts before Round 1. Deliberately NOT
   here: approving members, editing ratings, deleting games. A removed
   person can rejoin with a current member's invite — janitor, not
   gatekeeper — which is also why resetting the code is the real tool
   when a link has been forwarded too far. */

app.post('/api/crews/:id/admin/rename', (req, res) => {
  const ctx = crewAdminContext(req);
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew, p } = ctx;
  const clean = String((req.body || {}).name || '').trim().replace(/\s+/g, ' ');
  if ((crew.kind || 'crew') === 'crew') {
    if ([...clean].length < 2) return bad(res, 400, 'Give your crew a name (at least 2 characters).');
    if ([...clean].length > 18) return bad(res, 400, 'Crew names are 18 characters max — shorten it a little.');
  } else if (clean.length < 2 || clean.length > 48) {
    return bad(res, 400, 'Sesh names are 2 to 48 characters.');
  }
  if (clean !== crew.name) {
    const ts = nowIso();
    tx(() => {
      db.prepare('UPDATE crews SET name = ? WHERE id = ?').run(clean, crew.id);
      // A started sesh and its session row keep one name everywhere.
      db.prepare('UPDATE sessions SET title = ? WHERE started_crew_id = ?').run(clean, crew.id);
      crewActivity(crew.id, p.id, `${p.name} renamed "${crew.name}" to "${clean}"`, ts);
    });
  }
  res.json({ crewId: crew.id, name: clean, crews: playerCrews(p.id) });
});

app.post('/api/crews/:id/admin/remove-member', (req, res) => {
  const ctx = crewAdminContext(req);
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew, p, role } = ctx;
  const target = getPlayer(Number((req.body || {}).memberId));
  if (!target) return bad(res, 404, 'That player was not found.');
  const membership = db.prepare('SELECT * FROM crew_members WHERE crew_id = ? AND player_id = ?')
    .get(crew.id, target.id);
  if (!membership) return bad(res, 400, 'That player is not on this roster.');
  if (target.id === p.id) return bad(res, 400, 'Use Leave for yourself — this removes somebody else.');
  if (crewAdminId(crew) === target.id) {
    return bad(res, 403, crew.kind === 'sesh' ? 'The organizer cannot be removed.' : 'The crew admin cannot be removed — transfer the crew first.');
  }
  if (role === 'co-admin' && membership.is_co_admin === 1) {
    return bad(res, 403, 'Only the crew admin can remove a co-admin.');
  }
  if (crew.kind === 'sesh') {
    // A sesh roster is the record of who played. Before any game or
    // assigned court, tidying is fine; after that, leave them out of
    // the next round instead of rewriting the sesh.
    const session = sessionForStartedCrew(crew.id);
    const assigned = session && db.prepare(
      `SELECT 1 FROM format_matches m JOIN format_rounds r ON r.id = m.round_id
       WHERE r.session_id = ? AND (m.a1 = ? OR m.a2 = ? OR m.b1 = ? OR m.b2 = ?) LIMIT 1`
    ).get(session.id, target.id, target.id, target.id, target.id);
    if (playerHasCrewGame(crew.id, target.id) || assigned) {
      return bad(res, 400, 'That player is already in a game or an assigned court in this sesh, so they stay on its record.');
    }
    if (session && !session.is_quick) {
      return bad(res, 400, 'This sesh has sign-ups — remove them from the sesh invite page so the waitlist moves up.');
    }
  }
  const ts = nowIso();
  tx(() => {
    // Membership only: games, PPI, history stay; Crews Reppin drops
    // with the membership; a co-admin role drops with it too.
    db.prepare('DELETE FROM crew_members WHERE crew_id = ? AND player_id = ?').run(crew.id, target.id);
    const session = crew.kind === 'sesh' ? sessionForStartedCrew(crew.id) : null;
    if (session) {
      db.prepare('DELETE FROM format_attendees WHERE session_id = ? AND player_id = ?')
        .run(session.id, target.id);
    }
    crewActivity(crew.id, p.id, `${p.name} removed ${target.name} from the ${crew.kind === 'sesh' ? 'sesh' : 'crew'}`, ts);
  });
  res.json({ removed: true, crews: playerCrews(p.id) });
});

app.post('/api/crews/:id/admin/reset-join-code', (req, res) => {
  const ctx = crewAdminContext(req);
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew, p } = ctx;
  let code = uniqueCrewJoinCode(crew.name);
  if (code === crew.join_code) code = uniqueCrewJoinCode(crew.name);
  if (!code) return bad(res, 500, 'Could not create a join code — try again.');
  tx(() => {
    // One column is the code AND the link/QR, so the old ones die here.
    db.prepare('UPDATE crews SET join_code = ? WHERE id = ?').run(code, crew.id);
    crewActivity(crew.id, p.id, `${p.name} reset the join code — old invite links no longer work`);
  });
  res.json({ crewId: crew.id, joinCode: code, crews: playerCrews(p.id) });
});

app.post('/api/crews/:id/admin/co-admin', (req, res) => {
  const ctx = crewAdminContext(req, { adminOnly: true });
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew, p } = ctx;
  if (crew.kind === 'sesh') return bad(res, 400, 'Co-admins belong to a regular crew — a sesh has its organizer.');
  const { memberId, coAdmin } = req.body || {};
  if (typeof coAdmin !== 'boolean') return bad(res, 400, 'Co-admin must be true or false.');
  const target = getPlayer(Number(memberId));
  if (!target || target.removed_at) return bad(res, 404, 'That player no longer has a card.');
  if (target.id === p.id) return bad(res, 400, 'You are already the crew admin.');
  const membership = db.prepare('SELECT * FROM crew_members WHERE crew_id = ? AND player_id = ?')
    .get(crew.id, target.id);
  if (!membership) return bad(res, 400, 'A co-admin has to be a current crew member.');
  tx(() => {
    db.prepare('UPDATE crew_members SET is_co_admin = ? WHERE crew_id = ? AND player_id = ?')
      .run(coAdmin ? 1 : 0, crew.id, target.id);
    crewActivity(crew.id, p.id, coAdmin
      ? `${p.name} made ${target.name} a co-admin`
      : `${p.name} removed ${target.name} as co-admin`);
  });
  res.json({ crewId: crew.id, memberId: target.id, coAdmin });
});

app.post('/api/crews/:id/admin/transfer', (req, res) => {
  const ctx = crewAdminContext(req, { adminOnly: true });
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew, p } = ctx;
  if (crew.kind === 'sesh') return bad(res, 400, 'A sesh stays with its organizer — transfer is for a regular crew.');
  const target = getPlayer(Number((req.body || {}).memberId));
  if (!target || target.removed_at) return bad(res, 404, 'That player no longer has a card.');
  if (target.id === p.id) return bad(res, 400, 'You are already the crew admin.');
  const membership = db.prepare('SELECT * FROM crew_members WHERE crew_id = ? AND player_id = ?')
    .get(crew.id, target.id);
  if (!membership) return bad(res, 400, 'The new admin has to be a current crew member.');
  tx(() => {
    db.prepare('UPDATE crews SET admin_player_id = ? WHERE id = ?').run(target.id, crew.id);
    db.prepare('UPDATE crew_members SET is_co_admin = 0 WHERE crew_id = ? AND player_id = ?')
      .run(crew.id, target.id);
    // The person handing it over stays on as co-admin, so a mistaken
    // transfer is one conversation, not a lockout. They can leave now.
    db.prepare('UPDATE crew_members SET is_co_admin = 1 WHERE crew_id = ? AND player_id = ?')
      .run(crew.id, p.id);
    crewActivity(crew.id, p.id, `${p.name} transferred the crew to ${target.name}`);
  });
  res.json({ crewId: crew.id, adminPlayerId: target.id, crews: playerCrews(p.id) });
});

/* Immediate / started format sesh: courts are fixable until Round 1 is
   drawn, never under a round being played. */
app.post('/api/crews/:id/admin/courts', (req, res) => {
  const ctx = crewAdminContext(req, { adminOnly: true });
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew } = ctx;
  const session = crew.kind === 'sesh' ? sessionForStartedCrew(crew.id) : null;
  if (!isFormatSession(session)) return bad(res, 400, 'Courts belong to a format sesh.');
  if (formatRoundsStarted(session.id)) {
    return bad(res, 400, 'Round 1 is already drawn, so the courts cannot change now.');
  }
  const courtCount = Number((req.body || {}).courtCount);
  if (!Number.isInteger(courtCount) || courtCount < 1 || courtCount > 16) {
    return bad(res, 400, 'Courts must be a whole number between 1 and 16.');
  }
  if (session.game_format === 'king_of_court' && courtCount < 2) {
    return bad(res, 400, 'King of the Court needs at least 2 courts.');
  }
  db.prepare('UPDATE sessions SET court_count = ? WHERE id = ?').run(courtCount, session.id);
  res.json({ crewId: crew.id, courtCount });
});

/* ---------------- sesh game formats (Larry, Dec 11, 2026) --------------
 * Round Robin, Popcorn and King of the Court on one rounds engine
 * (lib/formats.js): the organizer taps who's here, PPI assigns the
 * courts, each court enters its score, and the next round is built
 * from there. Settled calls, all of them load-bearing here:
 *   - Matchups never use PPI. Popcorn is random, Round Robin rotates
 *     on partner/opponent/sit-out fairness alone, and King of the Court
 *     starts random and then moves people only on that day's wins and
 *     losses.
 *   - Format games ALWAYS count toward PPI. There is no toggle: a
 *     court's score is an ordinary games row in the started sesh crew,
 *     so ratings, history, awards, standings and the 24-hour veto all
 *     work like they do today.
 *   - The organizer runs the rounds and may enter or fix any court's
 *     score in a format sesh, so one forgotten score never blocks the
 *     next round. Players enter their own court's. The matchup was
 *     assigned by the app and all four players see it, and the veto
 *     still protects everyone — this is not the fake-game hole the
 *     hand-logged rule was built to close, and hand-logging into a
 *     format sesh is refused outright (see /api/games).
 *   - Assigned rematches skip the duplicate guard: the app assigned
 *     the game, it knows it is real. One score per court per round.
 *   - A veto reverses the PPI move and drops the game from standings
 *     and awards, but never rewinds the format: later rounds were
 *     played in good faith, and a vetoed court's stored score still
 *     says who moved up.
 *   - The rounds target is soft, a live format runs past the scheduled
 *     end until the organizer ends it, and an ended sesh is locked.
 * Phone numbers never appear here: people go through publicPlayer, and
 * the session token is never included. */

/* The rounds as stored: each round, its assigned matches (with the
   games row once a score is in), and who sat out. */
function formatRoundsData(sessionId) {
  return db.prepare(
    'SELECT * FROM format_rounds WHERE session_id = ? ORDER BY round_no ASC'
  ).all(sessionId).map(r => ({
    id: r.id,
    roundNo: r.round_no,
    createdAt: r.created_at,
    matches: db.prepare(
      'SELECT * FROM format_matches WHERE round_id = ? ORDER BY court_no ASC'
    ).all(r.id).map(m => ({
      ...m,
      game: m.game_id ? db.prepare('SELECT * FROM games WHERE id = ?').get(m.game_id) || null : null,
    })),
    sitOutIds: db.prepare(
      'SELECT player_id FROM format_sitouts WHERE round_id = ? ORDER BY player_id ASC'
    ).all(r.id).map(x => x.player_id),
  }));
}

/* Final/live standings from COUNTED assigned format games only — a
   vetoed game drops straight out, and nothing hand-logged can get in.
   Win percentage first, so sitting out never punishes anybody, then
   point difference, wins, points for, and name. An exact tie on the
   first four shares a rank (standard competition ranking: two players
   tied for 1st make the next player 3rd). Everybody ever on the
   roster is listed; somebody with no counted game yet sits below
   everybody who has played, and never reaches the podium. */
function formatStandings(attendeeIds, rounds, playerOf) {
  const rec = new Map(attendeeIds.map(id => [id, {
    playerId: id, games: 0, wins: 0, losses: 0, pointsFor: 0, pointsAgainst: 0,
  }]));
  for (const round of rounds) {
    for (const m of round.matches) {
      if (!m.game || m.game.status !== 'counted') continue;
      const sides = [
        { ids: [m.a1, m.a2], mine: m.game.score_a, theirs: m.game.score_b },
        { ids: [m.b1, m.b2], mine: m.game.score_b, theirs: m.game.score_a },
      ];
      for (const side of sides) {
        for (const id of side.ids) {
          if (!rec.has(id)) {
            rec.set(id, { playerId: id, games: 0, wins: 0, losses: 0, pointsFor: 0, pointsAgainst: 0 });
          }
          const r = rec.get(id);
          r.games++;
          if (side.mine > side.theirs) r.wins++; else r.losses++;
          r.pointsFor += side.mine;
          r.pointsAgainst += side.theirs;
        }
      }
    }
  }
  const rows = [...rec.values()].map(r => ({
    ...r,
    player: playerOf(r.playerId),
    pct: r.games ? r.wins / r.games : 0,
    pointDiff: r.pointsFor - r.pointsAgainst,
  })).filter(r => r.player);
  rows.sort((x, y) =>
    (y.games > 0) - (x.games > 0) ||
    y.pct - x.pct ||
    y.pointDiff - x.pointDiff ||
    y.wins - x.wins ||
    y.pointsFor - x.pointsFor ||
    x.player.name.localeCompare(y.player.name) ||
    x.playerId - y.playerId);
  const tied = (x, y) => (x.games > 0) === (y.games > 0) &&
    x.pct === y.pct && x.pointDiff === y.pointDiff &&
    x.wins === y.wins && x.pointsFor === y.pointsFor;
  rows.forEach((r, i) => {
    r.rank = i && tied(r, rows[i - 1]) ? rows[i - 1].rank : i + 1;
  });
  return rows.map(r => ({
    player: r.player,
    games: r.games,
    wins: r.wins,
    losses: r.losses,
    winPct: round3(r.pct),
    pointDiff: r.pointDiff,
    pointsFor: r.pointsFor,
    pointsAgainst: r.pointsAgainst,
    rank: r.rank,
  }));
}

/* Everything the format screen needs, or null for a regular crew and
   Open Play. A quick format sesh has no sign-ups, so its who's-here
   base list is the sesh roster itself (the creator, anyone Quick
   Added or joined by code), with walk-up search for the rest. The podium exists only once the sesh is
   over and its organizer asked for one: places 1-3 from the final
   standings, exact ties sharing a place, fewer than three players
   with a counted game simply showing fewer places. */
function formatSeshView(crew) {
  if (!crew || crew.kind !== 'sesh') return null;
  const s = sessionForStartedCrew(crew.id);
  if (!isFormatSession(s)) return null;
  const cache = new Map();
  const playerOf = (id) => {
    if (!cache.has(id)) cache.set(id, publicPlayer(getPlayer(id)));
    return cache.get(id);
  };
  const attendees = db.prepare(
    'SELECT * FROM format_attendees WHERE session_id = ? ORDER BY rowid ASC'
  ).all(s.id);
  const roundsData = formatRoundsData(s.id);
  const standings = formatStandings(attendees.map(a => a.player_id), roundsData, playerOf);
  const life = crewSeshLifecycle(crew);
  const isOver = !!(life && (life.isOver || life.seshStatus === 'expired'));
  let podium = null;
  if (isOver && s.show_podium !== 0) {
    podium = [];
    for (const entry of standings.filter(r => r.games > 0 && r.rank <= 3)) {
      let place = podium.find(p => p.place === entry.rank);
      if (!place) { place = { place: entry.rank, entries: [] }; podium.push(place); }
      place.entries.push(entry);
    }
  }
  return {
    sessionId: s.id,
    crewId: crew.id,
    gameFormat: s.game_format,
    formatLabel: FORMAT_LABELS[s.game_format] || s.game_format,
    courtCount: s.court_count,
    showPodium: s.show_podium !== 0,
    showAwards: s.show_awards !== 0,
    roundsTarget: s.rounds_target,
    organizerId: s.created_by,
    isQuick: !!s.is_quick,
    isOver,
    seshStatus: life ? life.seshStatus : null,
    // Same shape as the crew detail's, so who's-here can preload the
    // crew (unchecked) beside the confirmed list below.
    sourceCrew: sourceCrewView(crew),
    confirmed: (s.is_quick
      ? db.prepare('SELECT player_id FROM crew_members WHERE crew_id = ? ORDER BY rowid ASC').all(crew.id)
      : db.prepare(
          "SELECT player_id FROM session_signups WHERE session_id = ? AND status = 'confirmed' ORDER BY id ASC"
        ).all(s.id)
    ).map(r => playerOf(r.player_id)).filter(Boolean),
    attendees: attendees
      .map(a => ({ player: playerOf(a.player_id), active: a.active !== 0 }))
      .filter(a => a.player),
    rounds: roundsData.map(r => {
      const scoresIn = r.matches.filter(m => m.game).length;
      return {
        id: r.id,
        roundNo: r.roundNo,
        matches: r.matches.map(m => ({
          id: m.id,
          courtNo: m.court_no,
          teamA: [playerOf(m.a1), playerOf(m.a2)],
          teamB: [playerOf(m.b1), playerOf(m.b2)],
          gameId: m.game ? m.game.id : null,
          scoreA: m.game ? m.game.score_a : null,
          scoreB: m.game ? m.game.score_b : null,
          status: m.game ? m.game.status : 'pending',
          submittedBy: m.game ? m.game.submitted_by : null,
        })),
        sitOuts: r.sitOutIds.map(playerOf).filter(Boolean),
        scoresIn,
        total: r.matches.length,
        complete: r.matches.length > 0 && scoresIn === r.matches.length,
      };
    }),
    currentRoundNo: roundsData.length ? roundsData[roundsData.length - 1].roundNo : 0,
    standings,
    podium,
  };
}

/* Shared checks for the three format actions. Returns the crew, its
   session and the caller, or the HTTP error to send. */
function formatContext(req) {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return { httpError: [404, 'Crew not found.'] };
  const p = getPlayer(Number((req.body || {}).playerId));
  if (!p || p.removed_at) return { httpError: [404, 'Player not found.'] };
  const s = crew.kind === 'sesh' ? sessionForStartedCrew(crew.id) : null;
  if (!isFormatSession(s)) {
    return { httpError: [400, 'This sesh has no game format — its games are logged by hand.'] };
  }
  const life = crewSeshLifecycle(crew);
  if (!life || life.isOver || life.seshStatus === 'expired') {
    return { httpError: [400, 'This sesh is over — its final breakdown is locked in.'] };
  }
  return { crew, s, p, isOrganizer: s.created_by === p.id };
}

/* The organizer starts each round — one person driving keeps it clean,
   and a tap between rounds is the natural pause for water and court
   changes. Round 1 takes who's here (confirmed players pre-checked on
   the phone, no-shows unchecked, a walk-up with a PPI card added), so
   a no-show was simply never in the format. Later rounds reuse the
   active roster, or take a fresh one: late arrivals are in from the
   next round (at the bottom court in King of the Court), early leavers
   come out, and games already played never change. The previous round
   must be fully scored first. The target is soft: rounds keep coming
   past it while the courts are still yours. */
app.post('/api/crews/:id/format/start-round', (req, res) => {
  autoStartDueSessions();
  const ctx = formatContext(req);
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew, s, p } = ctx;
  if (!ctx.isOrganizer) return bad(res, 403, 'Only the organizer can start a round.');
  const rounds = formatRoundsData(s.id);
  const last = rounds[rounds.length - 1];
  if (last && last.matches.some(m => !m.game)) {
    return bad(res, 400, `Round ${last.roundNo} still has a court without a score — every score has to be in before the next round.`);
  }

  const body = req.body || {};
  let roster = null;
  if (body.playerIds !== undefined && body.playerIds !== null) {
    if (!Array.isArray(body.playerIds)) return bad(res, 400, "Who's here could not be read.");
    roster = body.playerIds.map(Number);
    if (roster.some(id => !Number.isInteger(id) || id < 1)) {
      return bad(res, 400, "Who's here could not be read.");
    }
    if (new Set(roster).size !== roster.length) {
      return bad(res, 400, "Who's here lists somebody twice.");
    }
    for (const id of roster) {
      const pl = getPlayer(id);
      if (!pl || pl.removed_at) return bad(res, 400, 'Everybody in the format needs an active PPI card.');
    }
  } else if (!rounds.length) {
    return bad(res, 400, "Tap who's here first, then start Round 1.");
  } else {
    roster = db.prepare(
      'SELECT player_id FROM format_attendees WHERE session_id = ? AND active = 1 ORDER BY rowid ASC'
    ).all(s.id).map(r => r.player_id)
      .filter(id => { const pl = getPlayer(id); return pl && !pl.removed_at; });
  }
  if (s.game_format === 'king_of_court' && (s.court_count < 2 || roster.length < 8)) {
    return bad(res, 400, `King of the Court needs at least 2 courts and 8 players — ${roster.length} ${roster.length === 1 ? 'is' : 'are'} here.`);
  }
  if (roster.length < 4) {
    return bad(res, 400, `${FORMAT_LABELS[s.game_format]} needs at least 4 players — ${roster.length} ${roster.length === 1 ? 'is' : 'are'} here.`);
  }

  const roundNo = rounds.length ? rounds[rounds.length - 1].roundNo + 1 : 1;
  // Ids and assigned rounds only: no rating reaches the draw.
  const built = buildRound({
    format: s.game_format,
    playerIds: roster,
    courtCount: s.court_count,
    previousRounds: rounds.map(r => ({
      matches: r.matches.map(m => ({
        courtNo: m.court_no,
        teamA: [m.a1, m.a2],
        teamB: [m.b1, m.b2],
        scoreA: m.game ? m.game.score_a : null,
        scoreB: m.game ? m.game.score_b : null,
      })),
      sitOuts: r.sitOutIds,
    })),
  });
  const ts = nowIso();
  tx(() => {
    if (body.playerIds !== undefined && body.playerIds !== null) {
      db.prepare('UPDATE format_attendees SET active = 0 WHERE session_id = ?').run(s.id);
      const upsert = db.prepare(
        `INSERT INTO format_attendees (session_id, player_id, active, added_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(session_id, player_id) DO UPDATE SET active = 1`);
      for (const id of roster) upsert.run(s.id, id, ts);
    }
    // Everybody dealt in is on the sesh roster, walk-ups included, even
    // when the active roster was simply reused — and on the source
    // crew's roster too, planned or immediate, so a walk-up who plays
    // a crew sesh is a crew member from that round on.
    const member = db.prepare(
      `INSERT INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)
       ON CONFLICT(crew_id, player_id) DO UPDATE SET hidden_at = NULL`);
    for (const id of roster) {
      member.run(crew.id, id, ts);
      addToSourceCrew(crew.source_crew_id || s.crew_id, id, ts);
    }
    const info = db.prepare(
      'INSERT INTO format_rounds (session_id, round_no, created_at) VALUES (?, ?, ?)'
    ).run(s.id, roundNo, ts);
    const roundId = Number(info.lastInsertRowid);
    const addMatch = db.prepare(
      'INSERT INTO format_matches (round_id, court_no, a1, a2, b1, b2) VALUES (?, ?, ?, ?, ?, ?)');
    for (const m of built.matches) {
      addMatch.run(roundId, m.courtNo, m.teamA[0], m.teamA[1], m.teamB[0], m.teamB[1]);
    }
    const addSit = db.prepare('INSERT INTO format_sitouts (round_id, player_id) VALUES (?, ?)');
    for (const id of built.sitOuts) addSit.run(roundId, id);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, p.id, 'join',
        `${FORMAT_LABELS[s.game_format]} Round ${roundNo} is up — ${built.matches.length} court${built.matches.length === 1 ? '' : 's'}${built.sitOuts.length ? `, ${built.sitOuts.length} sitting` : ''}`, ts);
  });
  res.json({ formatSesh: formatSeshView(crew) });
});

/* One assigned court, found through its sesh so a match id from another
   sesh can never be scored here. */
function formatMatch(sessionId, matchId) {
  return db.prepare(
    `SELECT m.*, r.round_no AS round_no FROM format_matches m
     JOIN format_rounds r ON r.id = m.round_id
     WHERE m.id = ? AND r.session_id = ?`
  ).get(Number(matchId), sessionId) || null;
}

const formatGameNote = (playerId, a, b, scoreA, scoreB) =>
  `Game vs ${(a.some(x => x.id === playerId) ? b : a).map(x => x.name).join(' & ')} (${scoreA}–${scoreB})`;

/* A court's score. Anyone on that court may enter it, and the organizer
   may enter or fix any court's. A wrong score is fixed freely before
   the next round; once a later round exists only the organizer may
   correct it, and the round already being played is never re-drawn.
   A correction updates the one games row and rebuilds every rating
   from the event stream, so later games, rebaselines, vetoes, history
   and game moves all land exactly where the corrected score puts them
   — no hand-reversed deltas to drift. A vetoed court cannot be fixed:
   the veto stands, and undoing it is the vetoer's call. Ties do not
   log: a timed game that ends tied plays one more point. */
app.post('/api/crews/:id/format/matches/:matchId/score', (req, res) => {
  autoStartDueSessions();
  const ctx = formatContext(req);
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew, s, p } = ctx;
  const m = formatMatch(s.id, req.params.matchId);
  if (!m) return bad(res, 404, 'That court is not in this sesh.');
  const body = req.body || {};
  const scoreA = Number(body.scoreA), scoreB = Number(body.scoreB);
  if (!Number.isInteger(scoreA) || !Number.isInteger(scoreB) ||
      scoreA < 0 || scoreB < 0 || scoreA > 99 || scoreB > 99) {
    return bad(res, 400, 'Enter both scores.');
  }
  if (scoreA === scoreB) {
    return bad(res, 400, "A pickleball game can't end in a tie — play one more point.");
  }
  const ids = [m.a1, m.a2, m.b1, m.b2];
  const onCourt = ids.includes(p.id);
  const existing = m.game_id
    ? db.prepare('SELECT * FROM games WHERE id = ?').get(m.game_id) : null;
  if (existing && existing.status === 'voided') {
    return bad(res, 400, 'This game was vetoed, so its score cannot be changed — the veto stands.');
  }
  const laterRound = !!db.prepare(
    'SELECT 1 FROM format_rounds WHERE session_id = ? AND round_no > ? LIMIT 1'
  ).get(s.id, m.round_no);
  if (existing && laterRound && !ctx.isOrganizer) {
    return bad(res, 403, 'A later round is already up, so only the organizer can correct this score.');
  }
  if (!ctx.isOrganizer && !onCourt) {
    return bad(res, 403, "Only a player on this court, or the organizer, can enter this court's score.");
  }
  const players = ids.map(getPlayer);
  const teamA = players.slice(0, 2), teamB = players.slice(2);
  const ts = nowIso();
  let gameId;

  if (!existing) {
    if (players.some(pl => !pl || pl.removed_at)) {
      return bad(res, 400, 'A player on this court no longer has an active PPI card, so this score cannot be entered.');
    }
    // Straight in, past the duplicate guard on purpose: the app
    // assigned this court, and an assigned rematch at the same score
    // is a real second game. The match row is the one-score lock.
    const withRecalibration = (pl) => ({ ...pl, recalibration_games: recalibrationGamesFor(pl.id) });
    const deltas = computeDeltas({
      a1: withRecalibration(teamA[0]), a2: withRecalibration(teamA[1]),
      b1: withRecalibration(teamB[0]), b2: withRecalibration(teamB[1]),
    }, scoreA, scoreB);
    gameId = tx(() => {
      const info = db.prepare(
        'INSERT INTO games (crew_id, a1, a2, b1, b2, score_a, score_b, submitted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(crew.id, m.a1, m.a2, m.b1, m.b2, scoreA, scoreB, p.id, ts);
      const gid = Number(info.lastInsertRowid);
      db.prepare('UPDATE format_matches SET game_id = ? WHERE id = ?').run(gid, m.id);
      for (const pl of players) {
        const d = round3(deltas[pl.id]);
        const after = round3(pl.ppbr + d);
        db.prepare('INSERT INTO game_moves (game_id, player_id, delta) VALUES (?, ?, ?)').run(gid, pl.id, d);
        db.prepare('UPDATE players SET ppbr = ?, games_played = games_played + 1 WHERE id = ?').run(after, pl.id);
        db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(pl.id, gid, 'game', pl.ppbr, after, formatGameNote(pl.id, teamA, teamB, scoreA, scoreB), ts);
      }
      db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(crew.id, p.id, 'game',
          `Round ${m.round_no}, Court ${m.court_no}: ${teamA.map(x => x.name).join(' & ')} vs ${teamB.map(x => x.name).join(' & ')} — ${scoreA}–${scoreB}`, ts);
      return gid;
    });
  } else {
    gameId = existing.id;
    if (existing.score_a !== scoreA || existing.score_b !== scoreB) {
      tx(() => {
        db.prepare('UPDATE games SET score_a = ?, score_b = ? WHERE id = ?').run(scoreA, scoreB, gameId);
        for (const pl of players) {
          if (!pl) continue;
          db.prepare("UPDATE rating_history SET note = ? WHERE game_id = ? AND player_id = ? AND type = 'game'")
            .run(formatGameNote(pl.id, teamA, teamB, scoreA, scoreB), gameId, pl.id);
        }
        db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(crew.id, p.id, 'game',
            `${p.name} corrected Round ${m.round_no}, Court ${m.court_no} to ${scoreA}–${scoreB} — standings and PPI updated`, ts);
      });
      // Its own transaction, after the score lands: every rating is
      // rebuilt from the event stream under the corrected score.
      recomputeAllRatings();
    }
  }
  const g = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
  res.json({ formatSesh: formatSeshView(crew), game: gameView(g, p.id) });
});

/* A mid-round departure, the one hard case: before a court's score is
   in, the organizer swaps a sit-out from that same round into the
   court, and the player coming out takes the sit-out spot. A scored
   court never changes people. */
app.post('/api/crews/:id/format/matches/:matchId/swap', (req, res) => {
  autoStartDueSessions();
  const ctx = formatContext(req);
  if (ctx.httpError) return bad(res, ctx.httpError[0], ctx.httpError[1]);
  const { crew, s, p } = ctx;
  if (!ctx.isOrganizer) return bad(res, 403, 'Only the organizer can swap a player into a court.');
  const m = formatMatch(s.id, req.params.matchId);
  if (!m) return bad(res, 404, 'That court is not in this sesh.');
  if (m.game_id) return bad(res, 400, "This court's score is already in, so its players cannot change.");
  const body = req.body || {};
  const outId = Number(body.outPlayerId), inId = Number(body.inPlayerId);
  const column = ['a1', 'a2', 'b1', 'b2'].find(c => m[c] === outId);
  if (!column) return bad(res, 400, 'That player is not on this court.');
  const incoming = getPlayer(inId);
  if (!incoming || incoming.removed_at) return bad(res, 400, 'The player coming in needs an active PPI card.');
  const sitting = db.prepare(
    'SELECT 1 FROM format_sitouts WHERE round_id = ? AND player_id = ?').get(m.round_id, inId);
  if (!sitting) return bad(res, 400, 'Only a player sitting out this round can swap into a court.');
  const outgoing = getPlayer(outId);
  const ts = nowIso();
  tx(() => {
    db.prepare(`UPDATE format_matches SET ${column} = ? WHERE id = ?`).run(inId, m.id);
    db.prepare('DELETE FROM format_sitouts WHERE round_id = ? AND player_id = ?').run(m.round_id, inId);
    db.prepare('INSERT OR IGNORE INTO format_sitouts (round_id, player_id) VALUES (?, ?)').run(m.round_id, outId);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, p.id, 'join',
        `${incoming.name} swapped in for ${outgoing ? outgoing.name : 'a former player'} on Round ${m.round_no}, Court ${m.court_no}`, ts);
  });
  res.json({ formatSesh: formatSeshView(crew) });
});

app.get('/api/crews/:id', (req, res) => {
  autoStartDueSessions();
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  // Optional viewer context for that member's own display preference. A
  // missing/non-member viewer simply gets null; no other member's setting
  // is included in the roster or anywhere else in this response.
  const viewerId = Number(req.query.playerId);
  const viewerMember = Number.isInteger(viewerId) && viewerId > 0
    ? db.prepare('SELECT show_awards FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, viewerId)
    : null;
  const myShowAwards = viewerMember ? viewerMember.show_awards !== 0 : null;
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const checkedIn = new Set(
    db.prepare('SELECT player_id FROM checkins WHERE crew_id = ? AND substr(created_at,1,10) = ?').all(crew.id, todayPrefix).map(r => r.player_id)
  );
  const roster = db.prepare(`
    SELECT p.* FROM players p JOIN crew_members m ON m.player_id = p.id
    WHERE m.crew_id = ? ORDER BY p.ppbr DESC, p.name ASC`).all(crew.id)
    .map(p => ({ ...publicPlayer(p), checkedInToday: checkedIn.has(p.id) }));
  const activity = db.prepare(
    'SELECT type, detail, created_at AS createdAt FROM activity WHERE crew_id = ? ORDER BY id DESC LIMIT 30'
  ).all(crew.id);

  /* ⚡ The Surge — biggest single-day PPBR climb among crew members, games
     only (baseline/rebaseline rows don't count; veto reversals net against
     the day they're recorded). Days are America/Phoenix days. Last 7 days. */
  const phxDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Phoenix' }).format(new Date(iso));
  const surgeToday = phxDay(new Date().toISOString());
  const cutoffDay = phxDay(new Date(Date.now() - 6 * 86400000).toISOString());
  const cutoff14 = phxDay(new Date(Date.now() - 13 * 86400000).toISOString()); // 14-day award-history window
  const memberIds = new Set(roster.map(r => r.id));
  const crewGameIds = new Set(db.prepare('SELECT id FROM games WHERE crew_id = ?').all(crew.id).map(g => g.id));
  const hist = db.prepare(
    "SELECT player_id, game_id, type, ppbr_before, ppbr_after, created_at FROM rating_history WHERE type IN ('game', 'veto_reversal', 'veto_restore') ORDER BY created_at ASC, id ASC"
  ).all();
  const byDay = new Map();
  for (const h of hist) {
    if (!memberIds.has(h.player_id)) continue;
    if (!h.game_id || !crewGameIds.has(h.game_id)) continue; // a crew's Surge counts only games played in that crew
    const day = phxDay(h.created_at);
    if (day < cutoff14) continue;
    if (!byDay.has(day)) byDay.set(day, new Map());
    const m = byDay.get(day);
    if (!m.has(h.player_id)) m.set(h.player_id, { start: h.ppbr_before, end: h.ppbr_after, gameIds: new Set() });
    const rec = m.get(h.player_id);
    rec.end = h.ppbr_after;
    if (h.type === 'game' && h.game_id) rec.gameIds.add(h.game_id);
  }
  const nameById = new Map(roster.map(r => [r.id, r.name]));
  const dailyMovers = [];
  const pimpByDay = new Map();
  for (const [day, m] of byDay) {
    let best = null;
    for (const [pid, rec] of m) {
      const net = round3(rec.end - rec.start);
      if (!best || net > best.net) best = { date: day, playerId: pid, name: nameById.get(pid) || 'Former player', net, games: rec.gameIds.size };
    }
    if (best && best.net > 0) {
      pimpByDay.set(day, best);
      if (day >= cutoffDay) dailyMovers.push(best);
    }
  }
  dailyMovers.sort((a, b) => b.date.localeCompare(a.date));

  /* 🥒 Got Pickled and Put Away — shutouts (loser held to 0, winner 11+) in
     this crew's counted games, grouped by Phoenix day, last 7 days. Voided
     games drop off automatically since only counted games are read. */
  const pickleRows = db.prepare(`
    SELECT id, a1, a2, b1, b2, score_a, score_b, created_at FROM games
    WHERE crew_id = ? AND status = 'counted'
      AND ((score_a = 0 AND score_b >= 11) OR (score_b = 0 AND score_a >= 11))
    ORDER BY created_at DESC`).all(crew.id);
  const nameFor = (id) => { const p = getPlayer(id); return p ? p.name : 'Former player'; };
  const picklesByDay = new Map();
  for (const g of pickleRows) {
    const day = phxDay(g.created_at);
    if (day < cutoff14) continue;
    const aWon = g.score_a > g.score_b;
    const winIds = aWon ? [g.a1, g.a2] : [g.b1, g.b2];
    const loseIds = aWon ? [g.b1, g.b2] : [g.a1, g.a2];
    const entry = {
      gameId: g.id,
      winners: winIds.map(id => ({ id, name: nameFor(id) })),
      losers: loseIds.map(id => ({ id, name: nameFor(id) })),
      score: `${Math.max(g.score_a, g.score_b)}–0`,
      createdAt: g.created_at,
    };
    if (!picklesByDay.has(day)) picklesByDay.set(day, []);
    picklesByDay.get(day).push(entry);
  }
  const dailyPickles = [...picklesByDay.entries()]
    .filter(([date]) => date >= cutoffDay)
    .map(([date, games]) => ({ date, games }))
    .sort((a, b) => b.date.localeCompare(a.date));

  /* 🥒 The Gherkin Who Got Got — the day's hard-luck award: most losses in
     counted games that day; ties broken by the biggest PPBR drop that day
     (net from the same game/veto history pass as The Surge). */
  const dayGames = db.prepare(
    "SELECT a1, a2, b1, b2, score_a, score_b, created_at FROM games WHERE crew_id = ? AND status = 'counted' ORDER BY created_at ASC"
  ).all(crew.id);
  const lossByDay = new Map();
  const winByDay = new Map();
  const closeByDay = new Map();
  for (const g of dayGames) {
    if (g.score_a === g.score_b) continue;
    const day = phxDay(g.created_at);
    if (day < cutoff14) continue;
    if (!lossByDay.has(day)) { lossByDay.set(day, new Map()); winByDay.set(day, new Map()); closeByDay.set(day, new Map()); }
    const m = lossByDay.get(day), w = winByDay.get(day), c = closeByDay.get(day);
    const losers = g.score_a < g.score_b ? [g.a1, g.a2] : [g.b1, g.b2];
    const winners = g.score_a < g.score_b ? [g.b1, g.b2] : [g.a1, g.a2];
    const margin = Math.abs(g.score_a - g.score_b);
    for (const pid of losers) if (memberIds.has(pid)) m.set(pid, (m.get(pid) || 0) + 1);
    for (const pid of winners) if (memberIds.has(pid)) w.set(pid, (w.get(pid) || 0) + 1);
    if (margin <= 2) for (const pid of losers) if (memberIds.has(pid)) c.set(pid, (c.get(pid) || 0) + 1);
  }
  const dailyGherkins = [];
  const limpByDay = new Map();
  for (const [day, m] of lossByDay) {
    let best = null;
    for (const [pid, losses] of m) {
      const rec = byDay.has(day) ? byDay.get(day).get(pid) : null;
      const net = rec ? round3(rec.end - rec.start) : 0;
      const cand = { date: day, playerId: pid, name: nameById.get(pid) || 'Former player', losses, net };
      if (!best || cand.losses > best.losses || (cand.losses === best.losses && cand.net < best.net)) best = cand;
    }
    if (best) {
      limpByDay.set(day, best);
      if (day >= cutoffDay) dailyGherkins.push(best);
    }
  }
  dailyGherkins.sort((a, b) => b.date.localeCompare(a.date));

  /* 🏆 The Biggest Winner — most wins in counted games that day; ties broken
     by the biggest PPBR climb that day. */
  const dailyWinners = [];
  const winnerByDay = new Map();
  for (const [day, w] of winByDay) {
    let best = null;
    for (const [pid, wins] of w) {
      const rec = byDay.has(day) ? byDay.get(day).get(pid) : null;
      const net = rec ? round3(rec.end - rec.start) : 0;
      const cand = { date: day, playerId: pid, name: nameById.get(pid) || 'Former player', wins, net };
      if (!best || cand.wins > best.wins || (cand.wins === best.wins && cand.net > best.net)) best = cand;
    }
    if (best) {
      winnerByDay.set(day, best);
      if (day >= cutoffDay) dailyWinners.push(best);
    }
  }
  dailyWinners.sort((a, b) => b.date.localeCompare(a.date));

  /* 🎬 Almost Famous — most losses by two points or less that day (the
     heartbreak award); ties broken by the biggest PPBR drop that day. */
  const dailyAlmost = [];
  const almostByDay = new Map();
  for (const [day, c] of closeByDay) {
    let best = null;
    for (const [pid, closeLosses] of c) {
      const rec = byDay.has(day) ? byDay.get(day).get(pid) : null;
      const net = rec ? round3(rec.end - rec.start) : 0;
      const cand = { date: day, playerId: pid, name: nameById.get(pid) || 'Former player', closeLosses, net };
      if (!best || cand.closeLosses > best.closeLosses || (cand.closeLosses === best.closeLosses && cand.net < best.net)) best = cand;
    }
    if (best) {
      almostByDay.set(day, best);
      if (day >= cutoffDay) dailyAlmost.push(best);
    }
  }
  dailyAlmost.sort((a, b) => b.date.localeCompare(a.date));

  /* 🏆 Award history — all five daily awards merged per Phoenix day,
     last 14 days, newest first. A day appears if it had any award. */
  const allDays = new Set([...pimpByDay.keys(), ...limpByDay.keys(), ...picklesByDay.keys(), ...winnerByDay.keys(), ...almostByDay.keys()]);
  const awardHistory = [...allDays].sort((a, b) => b.localeCompare(a)).map(date => ({
    date,
    pimp: pimpByDay.get(date) || null,
    limp: limpByDay.get(date) || null,
    pickles: picklesByDay.get(date) || [],
    winner: winnerByDay.get(date) || null,
    almost: almostByDay.get(date) || null,
  }));

  /* ⚡ Quick Pickle Sesh recap — for a sesh, the same five awards computed
     over ALL of the sesh's counted games (a sesh is one outing, so its whole
     game list IS the breakdown), not per day. */
  let seshAwards = null;
  if (crew.kind === 'sesh') {
    const wins = new Map(), losses = new Map(), closeL = new Map(), nets = new Map();
    const pickles = [];
    for (const g of dayGames) {
      if (g.score_a === g.score_b) continue;
      const winners = g.score_a > g.score_b ? [g.a1, g.a2] : [g.b1, g.b2];
      const losers = g.score_a > g.score_b ? [g.b1, g.b2] : [g.a1, g.a2];
      const margin = Math.abs(g.score_a - g.score_b);
      for (const pid of winners) if (memberIds.has(pid)) wins.set(pid, (wins.get(pid) || 0) + 1);
      for (const pid of losers) if (memberIds.has(pid)) {
        losses.set(pid, (losses.get(pid) || 0) + 1);
        if (margin <= 2) closeL.set(pid, (closeL.get(pid) || 0) + 1);
      }
      if (Math.min(g.score_a, g.score_b) === 0) {
        pickles.push({
          a1: winners[0], a2: winners[1], b1: losers[0], b2: losers[1],
          a1Name: nameById.get(winners[0]) || 'Former player', a2Name: nameById.get(winners[1]) || 'Former player',
          b1Name: nameById.get(losers[0]) || 'Former player', b2Name: nameById.get(losers[1]) || 'Former player',
          scoreA: Math.max(g.score_a, g.score_b), scoreB: 0,
        });
      }
    }
    const moveRows = db.prepare(`SELECT mv.player_id AS pid, SUM(mv.delta) AS net FROM game_moves mv
      JOIN games g ON g.id = mv.game_id WHERE g.crew_id = ? AND g.status = 'counted' GROUP BY mv.player_id`).all(crew.id);
    for (const r of moveRows) nets.set(r.pid, round3(r.net));
    const pickBest = (map, tieHigh) => {
      let best = null;
      for (const [pid, n] of map) {
        const cand = { playerId: pid, name: nameById.get(pid) || 'Former player', count: n, net: nets.get(pid) || 0 };
        if (!best || cand.count > best.count || (cand.count === best.count && (tieHigh ? cand.net > best.net : cand.net < best.net))) best = cand;
      }
      return best;
    };
    let pimp = null;
    for (const [pid, net] of nets) {
      if (net <= 0) continue;
      const cand = { playerId: pid, name: nameById.get(pid) || 'Former player', net };
      if (!pimp || cand.net > pimp.net) pimp = cand;
    }
    seshAwards = {
      games: dayGames.filter(g => g.score_a !== g.score_b).length,
      pimp, winner: pickBest(wins, true), limp: pickBest(losses, false), almost: pickBest(closeL, false), pickles,
    };
  }

  const sourceCrew = sourceCrewView(crew);
  res.json({ crew: { id: crew.id, name: crew.name, joinCode: crew.join_code, kind: crew.kind || 'crew', createdBy: crew.created_by || null, endedAt: crew.ended_at || null, createdAt: crew.created_at, showAwards: crew.show_awards !== 0, sourceCrewId: sourceCrew ? sourceCrew.id : null, sourceCrewName: sourceCrew ? sourceCrew.name : null, gameFormat: (sessionForStartedCrew(crew.id) || {}).game_format || null, ...(crewSeshLifecycle(crew) || { seshStatus: null, isOver: false, overAt: null, expiresAt: null, scheduledStartsAt: null, scheduledEndsAt: null }) }, sourceCrew, myShowAwards, admin: crewAdminView(crew, viewerId), roster, activity, dailyMovers, surgeToday, dailyPickles, dailyGherkins, dailyWinners, dailyAlmost, awardHistory, seshAwards, formatSesh: formatSeshView(crew) });
});

/* Add an EXISTING player (found via the name search) to a crew. The adder
   must belong to the target crew, and the added player must share a crew
   with the adder — nobody can pull in strangers. No phone needed: they
   already have a card. */
app.post('/api/crews/:id/add-member', (req, res) => {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const addLife = crewSeshLifecycle(crew);
  if (addLife && (addLife.isOver || addLife.seshStatus === 'expired')) return bad(res, 400, 'This sesh is over — no new members can be added.');
  const { playerId, memberId } = req.body || {};
  const adder = getPlayer(Number(playerId));
  if (!adder || adder.removed_at) return bad(res, 404, 'Player not found.');
  const member = getPlayer(Number(memberId));
  if (!member || member.removed_at) return bad(res, 404, 'That player no longer has a card.');
  const adderIn = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, adder.id);
  if (!adderIn) return bad(res, 403, 'You are not a member of this crew.');
  const existing = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, member.id);
  if (existing) {
    addToSourceCrew(crew.source_crew_id, member.id);
    return res.json({ player: publicPlayer(member), alreadyMember: true });
  }
  // Directory-era rule (Dec 9, 2026): the Players tab makes every
  // cardholder findable, so a crew member can add ANY cardholder to a
  // crew they belong to — no shared-crew requirement anymore. The
  // adder must still be a member of the target crew (checked above).
  const ts = nowIso();
  tx(() => {
    db.prepare('INSERT INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(crew.id, member.id, ts);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, member.id, 'join', `${member.name} was added to ${crew.name} by ${adder.name}`, ts);
    // Added to a crew-linked sesh is included in it: on the crew roster.
    addToSourceCrew(crew.source_crew_id, member.id, ts);
  });
  res.status(201).json({ player: publicPlayer(member), alreadyMember: false });
});

/* ---------------- check-in ---------------- */

app.post('/api/checkins', (req, res) => {
  const { playerId, crewId, venue } = req.body || {};
  const p = getPlayer(Number(playerId));
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(crewId));
  if (!p || !crew) return bad(res, 404, 'Player or crew not found.');
  const v = venue && String(venue).trim() ? String(venue).trim() : 'Life Time – Ocotillo';
  const ts = nowIso();
  tx(() => {
    db.prepare('INSERT INTO checkins (crew_id, player_id, venue, created_at) VALUES (?, ?, ?, ?)').run(crew.id, p.id, v, ts);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, p.id, 'checkin', `${p.name} checked in at ${v}`, ts);
  });
  res.status(201).json({ ok: true, venue: v });
});

/* ---------------- games ---------------- */

function gameView(g, viewerId) {
  const name = (id) => { const p = getPlayer(id); return p ? p.name : 'Player'; };
  const move = db.prepare('SELECT delta FROM game_moves WHERE game_id = ? AND player_id = ?').get(g.id, viewerId);
  const expiresAt = new Date(new Date(g.created_at).getTime() + VETO_WINDOW_MS).toISOString();
  const isPlayer = [g.a1, g.a2, g.b1, g.b2].includes(viewerId);
  return {
    id: g.id, crewId: g.crew_id,
    teamA: [name(g.a1), name(g.a2)], teamB: [name(g.b1), name(g.b2)],
    playerIds: [g.a1, g.a2, g.b1, g.b2],
    scoreA: g.score_a, scoreB: g.score_b,
    submittedBy: g.submitted_by, status: g.status,
    voidedBy: g.voided_by, voidedByName: g.voided_by ? name(g.voided_by) : null,
    voidedAt: g.voided_at || null,
    unvetoExpiresAt: g.voided_at ? new Date(new Date(g.voided_at).getTime() + VETO_WINDOW_MS).toISOString() : null,
    createdAt: g.created_at, vetoExpiresAt: expiresAt,
    myDelta: move ? move.delta : null,
    canVeto: g.status === 'counted' && isPlayer && Date.now() < new Date(expiresAt).getTime(),
    canUnveto: g.status === 'voided' && viewerId === g.voided_by && !!g.voided_at &&
      Date.now() < new Date(g.voided_at).getTime() + VETO_WINDOW_MS,
  };
}

app.post('/api/games', (req, res) => {
  const { crewId, submittedBy, partnerId, opp1Id, opp2Id, scoreMine, scoreOpp,
    a1Id, a2Id, b1Id, b2Id, confirmDuplicate } = req.body || {};
  /* crewId is OPTIONAL: absent/null means a crew-less "quick game" — a
     one-off game (e.g. at the park) between any four active cardholders.
     Quick games move PPIs, history and lifetime stats exactly like crew
     games, but they belong to no crew: they never appear in any crew's
     awards, sesh breakdown, award history, or activity feed (all of those
     are computed strictly from games with that crew's id). */
  let crew = null;
  if (crewId !== undefined && crewId !== null && crewId !== '') {
    crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(crewId));
    if (!crew) return bad(res, 404, 'Crew not found.');
    const gameLife = crewSeshLifecycle(crew);
    if (gameLife && (gameLife.isOver || gameLife.seshStatus === 'expired')) return bad(res, 400, 'This sesh is over — its final breakdown is locked in. Start a new sesh or switch crews to keep logging.');
    // A format sesh's games are its assigned courts, full stop: a
    // hand-logged game would sit outside the rounds and standings and
    // could double-count a court. Scores go in on the court itself.
    const formatSession = crew.kind === 'sesh' ? sessionForStartedCrew(crew.id) : null;
    if (isFormatSession(formatSession)) {
      return bad(res, 400, `This is a ${FORMAT_LABELS[formatSession.game_format]} sesh — enter the score on your assigned court instead of logging a game by hand.`);
    }
  }
  /* The four players: either the explicit a1/a2/b1/b2 form (submitter must
     be one of the four) or the usual form where the submitter IS a1 and
     names a partner and two opponents. */
  let me, partner, o1, o2;
  if (a1Id !== undefined || a2Id !== undefined || b1Id !== undefined || b2Id !== undefined) {
    const tA = [getPlayer(Number(a1Id)), getPlayer(Number(a2Id))];
    const tB = [getPlayer(Number(b1Id)), getPlayer(Number(b2Id))];
    if ([...tA, ...tB].some(p => !p)) return bad(res, 400, 'Pick all four players first.');
    const submitter = getPlayer(Number(submittedBy));
    if (!submitter || ![...tA, ...tB].some(p => p.id === submitter.id)) {
      return bad(res, 403, 'Only one of the four players in a game can log it.');
    }
    // Re-anchor on the submitter: their team becomes team A (scoreMine is
    // the submitter's team's score), the submitter is stored as a1.
    const myTeam = tA.some(p => p.id === submitter.id) ? tA : tB;
    const theirTeam = myTeam === tA ? tB : tA;
    me = submitter;
    partner = myTeam.find(p => p.id !== submitter.id);
    [o1, o2] = theirTeam;
  } else {
    me = getPlayer(Number(submittedBy));
    partner = getPlayer(Number(partnerId));
    o1 = getPlayer(Number(opp1Id));
    o2 = getPlayer(Number(opp2Id));
    if (!me || !partner || !o1 || !o2) return bad(res, 400, 'Pick your partner and both opponents first.');
  }
  const ids = [me.id, partner.id, o1.id, o2.id];
  if (new Set(ids).size !== 4) return bad(res, 400, 'The four players in a game must all be different people.');
  if ([me, partner, o1, o2].some(p => p.removed_at)) {
    return bad(res, 400, 'All four players must have an active PPI card — one of these cards has been removed.');
  }
  const sm = Number(scoreMine), so = Number(scoreOpp);
  if (!Number.isInteger(sm) || !Number.isInteger(so) || sm < 0 || so < 0 || sm > 99 || so > 99) {
    return bad(res, 400, 'Enter both scores.');
  }
  if (sm === so) return bad(res, 400, 'A pickleball game can\'t end in a tie — check the score.');
  if (crew) {
    for (const id of ids) {
      const m = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, id);
      if (!m) return bad(res, 400, 'All four players must be in this crew.');
    }
  }
  /* Duplicate guard (Larry, Dec 10, 2026): if the exact same teams and
     score were already counted in the last 24 hours, stop before moving
     any ratings and make the person logging it confirm this is really a
     second game. Player order within a team does not matter, and neither
     does which team the second person was on: an opponent entering 6-11
     is the same game as the winner entering 11-6. Crew and quick games
     are checked together, since accidentally re-logging a crew game as a
     quick game is still a duplicate. Voided games do not trigger it. */
  if (confirmDuplicate !== true) {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const sameTeam = (x, y) => x.length === y.length && x.every(id => y.includes(id));
    const myTeam = [me.id, partner.id];
    const theirTeam = [o1.id, o2.id];
    const duplicate = db.prepare(
      `SELECT * FROM games
       WHERE status = 'counted' AND created_at >= ?
         AND (a1 = ? OR a2 = ? OR b1 = ? OR b2 = ?)
       ORDER BY id DESC`
    ).all(cutoff, me.id, me.id, me.id, me.id).find(g =>
      (sameTeam(myTeam, [g.a1, g.a2]) && sameTeam(theirTeam, [g.b1, g.b2]) &&
        sm === g.score_a && so === g.score_b) ||
      (sameTeam(myTeam, [g.b1, g.b2]) && sameTeam(theirTeam, [g.a1, g.a2]) &&
        sm === g.score_b && so === g.score_a));
    if (duplicate) {
      const logger = getPlayer(duplicate.submitted_by);
      return res.status(409).json({
        error: 'It looks like this game was already logged. Are you sure you want to log it?',
        code: 'POSSIBLE_DUPLICATE_GAME',
        existingGame: {
          ...gameView(duplicate, me.id),
          submittedByName: logger ? logger.name : null,
        },
      });
    }
  }
  const withRecalibration = (p) => ({ ...p, recalibration_games: recalibrationGamesFor(p.id) });
  const deltas = computeDeltas({
    a1: withRecalibration(me), a2: withRecalibration(partner),
    b1: withRecalibration(o1), b2: withRecalibration(o2),
  }, sm, so);
  const ts = nowIso();
  const gameId = tx(() => {
    const info = db.prepare(
      'INSERT INTO games (crew_id, a1, a2, b1, b2, score_a, score_b, submitted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(crew ? crew.id : null, me.id, partner.id, o1.id, o2.id, sm, so, me.id, ts);
    const gid = Number(info.lastInsertRowid);
    for (const p of [me, partner, o1, o2]) {
      const d = round3(deltas[p.id]);
      const after = round3(p.ppbr + d);
      db.prepare('INSERT INTO game_moves (game_id, player_id, delta) VALUES (?, ?, ?)').run(gid, p.id, d);
      db.prepare('UPDATE players SET ppbr = ?, games_played = games_played + 1 WHERE id = ?').run(after, p.id);
      db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(p.id, gid, 'game', p.ppbr, after, `Game vs ${p.id === me.id || p.id === partner.id ? `${o1.name} & ${o2.name}` : `${me.name} & ${partner.name}`} (${sm}–${so})`, ts);
    }
    if (crew) {
      db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(crew.id, me.id, 'game', `${me.name} & ${partner.name} vs ${o1.name} & ${o2.name} — ${sm}–${so}`, ts);
    }
    return gid;
  });
  const g = db.prepare('SELECT * FROM games WHERE id = ?').get(gameId);
  res.status(201).json({ game: gameView(g, me.id), players: [me, partner, o1, o2].map(p => publicPlayer(getPlayer(p.id))) });
});

app.get('/api/players/:id/games', (req, res) => {
  const pid = Number(req.params.id);
  if (!getPlayer(pid)) return bad(res, 404, 'Player not found.');
  const games = db.prepare(
    'SELECT * FROM games WHERE a1 = ? OR a2 = ? OR b1 = ? OR b2 = ? ORDER BY id DESC LIMIT 100'
  ).all(pid, pid, pid, pid).map(g => gameView(g, pid));
  res.json({ games });
});

app.post('/api/games/:id/veto', (req, res) => {
  const g = db.prepare('SELECT * FROM games WHERE id = ?').get(Number(req.params.id));
  if (!g) return bad(res, 404, 'Game not found.');
  const { playerId } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p) return bad(res, 404, 'Player not found.');
  if (![g.a1, g.a2, g.b1, g.b2].includes(p.id)) return bad(res, 403, 'Only one of the four players in this game can veto it.');
  if (g.status !== 'counted') return bad(res, 400, 'This game has already been voided.');
  const expires = new Date(g.created_at).getTime() + VETO_WINDOW_MS;
  if (Date.now() > expires) return bad(res, 400, 'The 24-hour veto window for this game has closed.');
  const ts = nowIso();
  tx(() => {
    const moves = db.prepare('SELECT * FROM game_moves WHERE game_id = ?').all(g.id);
    for (const m of moves) {
      const pl = getPlayer(m.player_id);
      const after = round3(pl.ppbr - m.delta);
      db.prepare('UPDATE players SET ppbr = ?, games_played = MAX(0, games_played - 1) WHERE id = ?').run(after, pl.id);
      db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(pl.id, g.id, 'veto_reversal', pl.ppbr, after, `Game #${g.id} voided by ${p.name} — rating change reversed`, ts);
    }
    db.prepare("UPDATE games SET status = 'voided', voided_by = ?, voided_at = ? WHERE id = ?").run(p.id, ts, g.id);
    if (g.crew_id) {
      db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(g.crew_id, p.id, 'veto', `${p.name} voided game #${g.id} ("Don't count this game") — ratings reversed for all four players`, ts);
    }
  });
  const updated = db.prepare('SELECT * FROM games WHERE id = ?').get(g.id);
  res.json({ game: gameView(updated, p.id) });
});

/* Undo a veto: only the player who cast it, within 24 hours of the veto.
   Re-applies the game's stored moves exactly and flips it back to counted. */
app.post('/api/games/:id/unveto', (req, res) => {
  const g = db.prepare('SELECT * FROM games WHERE id = ?').get(Number(req.params.id));
  if (!g) return bad(res, 404, 'Game not found.');
  const { playerId } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p) return bad(res, 404, 'Player not found.');
  if (g.status !== 'voided') return bad(res, 400, 'This game is not voided.');
  if (g.voided_by !== p.id) return bad(res, 403, 'Only the player who voided this game can undo the veto.');
  const expires = new Date(g.voided_at).getTime() + VETO_WINDOW_MS;
  if (Date.now() > expires) return bad(res, 400, 'The 24-hour window to undo this veto has closed.');
  const ts = nowIso();
  tx(() => {
    const moves = db.prepare('SELECT * FROM game_moves WHERE game_id = ?').all(g.id);
    for (const m of moves) {
      const pl = getPlayer(m.player_id);
      const after = round3(pl.ppbr + m.delta);
      db.prepare('UPDATE players SET ppbr = ?, games_played = games_played + 1 WHERE id = ?').run(after, pl.id);
      db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(pl.id, g.id, 'veto_restore', pl.ppbr, after, `Game #${g.id} veto undone by ${p.name} — rating change restored`, ts);
    }
    db.prepare("UPDATE games SET status = 'counted', voided_by = NULL, voided_at = NULL WHERE id = ?").run(g.id);
    if (g.crew_id) {
      db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(g.crew_id, p.id, 'unveto', `${p.name} undid the veto on game #${g.id} — the game counts again, ratings restored for all four players`, ts);
    }
  });
  const updated = db.prepare('SELECT * FROM games WHERE id = ?').get(g.id);
  res.json({ game: gameView(updated, p.id) });
});

app.get('/api/players/:id/history', (req, res) => {
  const pid = Number(req.params.id);
  if (!getPlayer(pid)) return bad(res, 404, 'Player not found.');
  const rows = db.prepare(
    'SELECT id, game_id AS gameId, type, ppbr_before AS ppbrBefore, ppbr_after AS ppbrAfter, note, created_at AS createdAt FROM rating_history WHERE player_id = ? ORDER BY id ASC'
  ).all(pid);
  res.json({ history: rows });
});

/* ---------------- scheduled session sign-up (Larry, Dec 10, 2026) -------
 * A future sesh with a fixed number of spots, shared by a long random
 * token link. Opening the link is a PREVIEW only — nobody is signed up
 * until they tap join. The creator is auto-confirmed; when the spots
 * fill, later sign-ups waitlist in sign-up order, and a confirmed player
 * dropping out promotes the earliest waitlisted player in the same
 * transaction, so the spot count is never wrong and the last spot can
 * never be taken twice. One hour before it begins the session converts
 * ITSELF into a Quick Pickle Sesh (Larry, Dec 10, 2026 — a 5 AM sesh
 * goes live at 4 AM, filled or not), once, carrying the confirmed
 * players; on game day the creator or any confirmed player can still
 * start it earlier by hand. Games log there as usual. Phone numbers
 * never appear in any session response:
 * people go through publicPlayer, like everywhere else. */

const SESSION_START_GRACE_MS = 15 * 60 * 1000;  // clock skew / "starting now"
const SESSION_MAX_MS = 24 * 60 * 60 * 1000;
const SESSION_AUTO_START_LEAD_MS = 60 * 60 * 1000; // goes live 1h before it begins
const SESSION_AUTO_START_SWEEP_MS = 30 * 1000;

/* Scheduled sessions only: a quick format sesh's internal token is
   never shown, and even guessed it opens no invite, RSVP or calendar. */
const sessionByToken = (token) =>
  db.prepare('SELECT * FROM sessions WHERE token = ? AND is_quick = 0').get(String(token || ''));

/* When a scheduled sesh was started and its Quick Pickle Sesh has since
   been ended, that end time — the sesh is over even if the scheduled
   end time is still ahead (they wrapped up early). */
function sessionStartedEndedAt(s) {
  if (!s.started_crew_id) return null;
  const crew = db.prepare('SELECT ended_at FROM crews WHERE id = ?').get(s.started_crew_id);
  return (crew && crew.ended_at) || null;
}

function sessionView(s, viewerId) {
  const signups = db.prepare(
    'SELECT * FROM session_signups WHERE session_id = ? ORDER BY id ASC').all(s.id);
  const people = (status) => signups
    .filter(r => r.status === status)
    .map(r => publicPlayer(getPlayer(r.player_id)))
    .filter(Boolean);
  const confirmed = people('confirmed');
  const crew = s.crew_id ? db.prepare('SELECT id, name FROM crews WHERE id = ?').get(s.crew_id) : null;
  const mine = viewerId ? signups.find(r => r.player_id === viewerId) : null;
  const life = sessionLifecycle(s);
  const myCrewHidden = !!(viewerId && s.started_crew_id && db.prepare(
    'SELECT hidden_at FROM crew_members WHERE crew_id = ? AND player_id = ?'
  ).get(s.started_crew_id, viewerId)?.hidden_at);
  return {
    id: s.id,
    token: s.token,
    title: s.title,
    location: s.location,
    note: s.note || '',
    startsAt: s.starts_at,
    endsAt: s.ends_at,
    timezone: s.timezone,
    spots: s.spots,
    courtsReserved: s.courts_reserved !== 0,
    gameFormat: s.game_format || 'open_play',
    formatLabel: FORMAT_LABELS[s.game_format] || FORMAT_LABELS.open_play,
    courtCount: s.court_count,
    showPodium: s.show_podium !== 0,
    showAwards: s.show_awards !== 0,
    roundsTarget: s.rounds_target,
    suggestedMin: s.suggested_min,
    suggestedMax: s.suggested_max,
    crew: crew ? { id: crew.id, name: crew.name } : null,
    organizer: publicPlayer(getPlayer(s.created_by)),
    confirmed,
    waitlist: people('waitlisted'),
    // No declined list (Larry, Dec 10, 2026): who's out isn't listed
    // anywhere. A player's own RSVP still rides along as myStatus.
    confirmedCount: confirmed.length,
    spotsLeft: Math.max(0, s.spots - confirmed.length),
    cancelledAt: s.cancelled_at || null,
    startedCrewId: s.started_crew_id || null,
    startedEndedAt: sessionStartedEndedAt(s),
    seshStatus: life.seshStatus,
    isOver: life.isOver,
    overAt: life.overAt,
    expiresAt: life.expiresAt,
    removedFromMyPage: !!(mine && mine.hidden_at) || myCrewHidden,
    myStatus: mine ? mine.status : null,
    invitedCrewMember: !!(viewerId && s.crew_id && db.prepare(
      'SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(s.crew_id, viewerId)),
    isOrganizer: !!viewerId && viewerId === s.created_by,
    createdAt: s.created_at,
  };
}

/* A viewer is optional on a preview link: an unknown or removed card id
   simply previews anonymously instead of blocking the page. */
function sessionViewer(id) {
  const p = getPlayer(Number(id));
  return p && !p.removed_at ? p : null;
}

/* If the session already converted into a Quick Pickle Sesh that is still
   going, a newly confirmed player (late join or waitlist promotion) lands
   on that sesh's roster too, so they can actually be picked for a game. */
function addConfirmedToStartedSesh(s, playerId) {
  if (!s.started_crew_id) return;
  const crew = db.prepare('SELECT id, ended_at FROM crews WHERE id = ?').get(s.started_crew_id);
  if (!crew || crew.ended_at) return;
  db.prepare('INSERT OR IGNORE INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)')
    .run(crew.id, playerId, nowIso());
}

/* The mirror image: somebody who says "I'm out" (or leaves) after the
   sesh went live comes OFF the live roster too — unless a game in that
   sesh already involves them. Games and rating history are the record
   and are never deleted or orphaned to tidy a roster, so a player with
   a game logged (counted or voided) stays a member; an ended sesh is
   likewise left exactly as it finished. */
function removeFromStartedSeshIfNoGames(s, playerId) {
  if (!s.started_crew_id) return;
  const crew = db.prepare('SELECT id, ended_at FROM crews WHERE id = ?').get(s.started_crew_id);
  if (!crew || crew.ended_at) return;
  const played = db.prepare(
    'SELECT 1 FROM games WHERE crew_id = ? AND (a1 = ? OR a2 = ? OR b1 = ? OR b2 = ?) LIMIT 1'
  ).get(crew.id, playerId, playerId, playerId, playerId);
  if (played) return;
  db.prepare('DELETE FROM crew_members WHERE crew_id = ? AND player_id = ?').run(crew.id, playerId);
}

/* Convert a scheduled session into its Quick Pickle Sesh, carrying the
   confirmed players (never the waitlist or the outs). Shared by the
   manual Start button and the one-hour auto-start so the two can never
   disagree or make two seshes. Callers run this inside a transaction
   and have already checked there is no live started crew (a dangling
   started_crew_id from a deleted sesh is simply overwritten). The sesh
   belongs to the session's creator, so only they can end or delete it,
   exactly like a sesh they made by hand. Returns the crew id, or null
   if no join code could be minted. */
function convertSessionToSesh(s, actor) {
  const name = s.title.slice(0, 48).trim() || 'Quick Pickle Sesh';
  const code = uniqueCrewJoinCode(name);
  if (!code) return null;
  const ts = nowIso();
  // The planned choices become the sesh's: its crew, and awards on or
  // off (a row from before the choice existed defaults ON, as it was).
  const info = db.prepare(
    "INSERT INTO crews (name, join_code, created_at, created_by, kind, show_awards, source_crew_id, admin_player_id) VALUES (?, ?, ?, ?, 'sesh', ?, ?, ?)"
  ).run(name, code, ts, s.created_by, s.show_awards === 0 ? 0 : 1, s.crew_id || null, s.created_by);
  const crewId = Number(info.lastInsertRowid);
  const confirmed = db.prepare(
    "SELECT player_id FROM session_signups WHERE session_id = ? AND status = 'confirmed' ORDER BY id ASC"
  ).all(s.id);
  const add = db.prepare('INSERT OR IGNORE INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)');
  for (const row of confirmed) add.run(crewId, row.player_id, ts);
  // The organizer is always confirmed (they cannot drop out), and a
  // manual caller is guaranteed a roster spot either way.
  add.run(crewId, s.created_by, ts);
  if (actor) add.run(crewId, actor.id, ts);
  // Accepting put outsiders on the crew roster when they said I'm in;
  // this catches up a sign-up from before that rule, and nobody else —
  // the waitlist and the outs are not carried in here.
  for (const row of confirmed) addToSourceCrew(s.crew_id, row.player_id, ts);
  if (actor) addToSourceCrew(s.crew_id, actor.id, ts);
  db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(crewId, actor ? actor.id : null, 'join',
      actor ? `${actor.name} started this Quick Pickle Sesh`
        : 'This Quick Pickle Sesh went live one hour before the sesh', ts);
  db.prepare('UPDATE sessions SET started_crew_id = ? WHERE id = ?').run(crewId, s.id);
  return crewId;
}

/* Auto-start (Larry, Dec 10, 2026): at starts_at minus one hour a
   scheduled sesh goes live by itself — 4 of 8 still plays — so it is
   sitting in everyone's crews and Log game picker with nobody tapping
   Start. No external cron: a 30-second interval (plus one sweep at
   boot) and a lazy sweep on the reads that show crews, Upcoming or a
   sesh, so a phone opening the app is never behind the clock. Each
   sesh converts in its own IMMEDIATE transaction, re-checked inside
   it, so the interval, a lazy read and a manual tap can never make
   duplicates. Cancelled never starts; already-started (even ended
   early) never restarts; and the window closes at the scheduled end —
   a server that was down catches up any time before the end, but a
   sesh that is already over is never resurrected into people's crew
   lists. A manual tap follows the same lifecycle lock. Times are
   UTC ISO, so this is timezone-proof. A sweep failure is logged and
   swallowed: it must never take Home down with it. */
function autoStartDueSessions(now = Date.now()) {
  let due;
  try {
    due = db.prepare(
      `SELECT s.id FROM sessions s
       WHERE s.cancelled_at IS NULL AND s.is_quick = 0
         AND s.starts_at <= ?
         AND s.ends_at > ?
         AND (s.started_crew_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM crews c WHERE c.id = s.started_crew_id))
       ORDER BY s.starts_at ASC, s.id ASC`
    ).all(new Date(now + SESSION_AUTO_START_LEAD_MS).toISOString(),
      new Date(now).toISOString());
  } catch (e) {
    console.error('sesh auto-start sweep failed:', e && e.message);
    return;
  }
  for (const { id } of due) {
    try {
      tx(() => {
        const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
        if (!s || s.cancelled_at) return;
        if (now < new Date(s.starts_at).getTime() - SESSION_AUTO_START_LEAD_MS) return;
        if (now >= new Date(s.ends_at).getTime()) return;
        if (s.started_crew_id &&
            db.prepare('SELECT 1 FROM crews WHERE id = ?').get(s.started_crew_id)) return;
        convertSessionToSesh(s, null);
      });
    } catch (e) {
      console.error('sesh auto-start failed:', e && e.message);
    }
  }
}

/* Fill every open confirmed spot from the front of the waitlist, in
   sign-up order. Callers run this inside the same transaction as the
   drop-out that opened the spot. Cancelled or finished sessions never
   promote anybody. */
function promoteSessionWaitlist(sessionId) {
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  if (!s || s.cancelled_at || sessionIsFinished(s)) return;
  for (;;) {
    const n = db.prepare(
      "SELECT COUNT(*) AS n FROM session_signups WHERE session_id = ? AND status = 'confirmed'"
    ).get(s.id).n;
    if (n >= s.spots) return;
    const next = db.prepare(
      "SELECT * FROM session_signups WHERE session_id = ? AND status = 'waitlisted' ORDER BY id ASC LIMIT 1"
    ).get(s.id);
    if (!next) return;
    db.prepare("UPDATE session_signups SET status = 'confirmed' WHERE id = ?").run(next.id);
    // Already on the crew roster from saying I'm in; idempotent either way.
    addToSourceCrew(s.crew_id, next.player_id);
    addConfirmedToStartedSesh(s, next.player_id);
  }
}

/* Self-removal cleanup, run inside the player-deletion transaction:
   upcoming sessions the player organized (and has not started) are
   cancelled — nobody should be counting on a sesh whose organizer is
   gone — and every sign-up of theirs is deleted, promoting the waitlist
   into any confirmed spot that opens in a session still on. */
function removePlayerFromSessions(playerId, ts) {
  db.prepare(
    'UPDATE sessions SET cancelled_at = ? WHERE created_by = ? AND cancelled_at IS NULL AND started_crew_id IS NULL AND ends_at > ?'
  ).run(ts, playerId, ts);
  const mine = db.prepare('SELECT * FROM session_signups WHERE player_id = ?').all(playerId);
  for (const row of mine) {
    db.prepare('DELETE FROM session_signups WHERE id = ?').run(row.id);
    if (row.status === 'confirmed') promoteSessionWaitlist(row.session_id);
  }
}

/* "Thursday 5 AM sesh" / "Thursday 5:30 AM sesh", in the creator's zone. */
function defaultSessionTitle(startsAt, timezone) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, weekday: 'long', hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(startsAt).map(p => [p.type, p.value]));
    const time = parts.minute === '00'
      ? `${parts.hour} ${parts.dayPeriod}`
      : `${parts.hour}:${parts.minute} ${parts.dayPeriod}`;
    return `${parts.weekday} ${time} sesh`;
  } catch { return 'Pickleball sesh'; }
}

app.post('/api/sessions', (req, res) => {
  const body = req.body || {};
  const p = getPlayer(Number(body.playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  for (const field of ['title', 'location', 'note', 'timezone']) {
    if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string') {
      return bad(res, 400, 'That sesh could not be read. Check the details and try again.');
    }
  }
  const titleIn = String(body.title || '').trim().replace(/\s+/g, ' ');
  const location = String(body.location || '').trim().replace(/\s+/g, ' ');
  const note = String(body.note || '').trim();
  if (titleIn.length > 100) return bad(res, 400, 'Keep the sesh name under 100 characters.');
  if (!location) return bad(res, 400, 'Add where you are playing.');
  if (location.length > 160) return bad(res, 400, 'Keep the location under 160 characters.');
  if (note.length > 1000) return bad(res, 400, 'Keep the note under 1000 characters.');

  const timezone = String(body.timezone || '').trim() || 'America/Phoenix';
  if (timezone.length > 64) return bad(res, 400, 'That timezone could not be read.');
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); }
  catch { return bad(res, 400, 'That timezone could not be read.'); }

  const isoDate = (v) => {
    if (typeof v !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.test(v.trim())) return null;
    const d = new Date(v.trim());
    return Number.isFinite(d.getTime()) ? d : null;
  };
  const startsAt = isoDate(body.startsAt);
  const endsAt = isoDate(body.endsAt);
  if (!startsAt || !endsAt) return bad(res, 400, 'Pick a valid date, start time and end time.');
  if (endsAt <= startsAt) return bad(res, 400, 'The end time has to be after the start time.');
  if (endsAt - startsAt > SESSION_MAX_MS) return bad(res, 400, 'A sesh can run up to 24 hours.');
  if (startsAt.getTime() < Date.now() - SESSION_START_GRACE_MS) {
    return bad(res, 400, 'That start time has already passed.');
  }

  const spots = body.spots === undefined || body.spots === null || body.spots === ''
    ? 8 : Number(body.spots);
  if (!Number.isInteger(spots) || spots < 2 || spots > 64) {
    return bad(res, 400, 'Spots must be a whole number between 2 and 64.');
  }
  if (body.courtsReserved !== undefined && typeof body.courtsReserved !== 'boolean') {
    return bad(res, 400, 'Courts reserved must be true or false.');
  }
  // The same awards choice an immediate sesh makes, kept on the session
  // until it starts and the choice moves onto the sesh crew. Default ON.
  if (body.showAwards !== undefined && typeof body.showAwards !== 'boolean') {
    return bad(res, 400, 'Show awards must be true or false.');
  }
  const sessionShowAwards = body.showAwards === undefined ? 1 : (body.showAwards ? 1 : 0);

  // Game format, read by the one shared helper (see above).
  const fmt = parseGameFormatOptions(body);
  if (fmt.error) return bad(res, 400, fmt.error);
  const { gameFormat, courtCount, showPodium, roundsTarget } = fmt;
  // Recommended/suggested PPI range removed (Larry, Dec 10, 2026): the
  // columns stay dormant for old rows, but new sessions never set them,
  // whatever a stale client sends.
  const suggestedMin = null, suggestedMax = null;

  // Plan for later, part of a crew: the one shared check, so a sesh can
  // no more be planned under another sesh (or a crew the creator is not
  // in) than it can be started under one.
  const source = sourceCrewForCreate(body, p);
  if (source.httpError) return bad(res, source.httpError[0], source.httpError[1]);
  const crewId = source.crew ? source.crew.id : null;

  const title = titleIn || defaultSessionTitle(startsAt, timezone);
  const ts = nowIso();
  const sessionId = tx(() => {
    const token = uniqueSessionToken();
    if (!token) throw new Error('session token collision');
    const info = db.prepare(
      `INSERT INTO sessions (token, title, location, note, starts_at, ends_at, timezone,
         spots, courts_reserved, suggested_min, suggested_max, crew_id, created_by, created_at,
         game_format, court_count, show_podium, rounds_target, show_awards)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(token, title, location, note, startsAt.toISOString(), endsAt.toISOString(), timezone,
      spots, body.courtsReserved ? 1 : 0, suggestedMin, suggestedMax, crewId, p.id, ts,
      gameFormat, courtCount, showPodium, roundsTarget, sessionShowAwards);
    const id = Number(info.lastInsertRowid);
    db.prepare(
      "INSERT INTO session_signups (session_id, player_id, status, created_at) VALUES (?, ?, 'confirmed', ?)"
    ).run(id, p.id, ts);
    return id;
  });
  // Planned inside the final hour? It is already go-live time.
  autoStartDueSessions();
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  res.status(201).json({ session: sessionView(s, p.id) });
});

/* Preview: reading a session link never signs anybody up. */
app.get('/api/sessions/:token', (req, res) => {
  autoStartDueSessions(); // an open sesh page polls this, so it flips live on time
  const s = sessionByToken(req.params.token);
  if (!s) return bad(res, 404, 'That sesh link does not match a scheduled sesh.');
  const viewer = sessionViewer(req.query.playerId);
  res.json({ session: sessionView(s, viewer ? viewer.id : null) });
});

/* Shared shape for the session actions: run the whole check-and-change in
   one IMMEDIATE transaction; the body returns either { httpError } or the
   JSON to send. */
function sessionAction(req, res, fn) {
  autoStartDueSessions(); // before the transaction: a due sesh is live first
  const p = getPlayer(Number((req.body || {}).playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const out = tx(() => {
    const s = sessionByToken(req.params.token);
    if (!s) return { httpError: [404, 'That sesh link does not match a scheduled sesh.'] };
    return fn(s, p);
  });
  if (out.httpError) return bad(res, out.httpError[0], out.httpError[1]);
  res.json(out);
}

app.post('/api/sessions/:token/join', (req, res) => sessionAction(req, res, (s, p) => {
  const existing = db.prepare(
    'SELECT * FROM session_signups WHERE session_id = ? AND player_id = ?').get(s.id, p.id);
  if (existing && existing.status !== 'declined') {
    // Duplicate join: no sign-up change, but a crew-linked sesh's roster
    // still catches up for a sign-up from before that rule.
    if (!s.cancelled_at && !sessionIsFinished(s)) addToSourceCrew(s.crew_id, p.id);
    return { session: sessionView(s, p.id) };
  }
  if (s.cancelled_at) return { httpError: [400, 'This sesh was cancelled, so sign-up is closed.'] };
  if (sessionIsFinished(s)) {
    return { httpError: [400, 'This sesh is over, so sign-up is closed.'] };
  }
  // Changing your mind after declining is a FRESH sign-up: delete and
  // re-insert below, so the new row id puts you at the back of the line,
  // never ahead of people who waitlisted while you were out.
  if (existing) db.prepare('DELETE FROM session_signups WHERE id = ?').run(existing.id);
  const n = db.prepare(
    "SELECT COUNT(*) AS n FROM session_signups WHERE session_id = ? AND status = 'confirmed'"
  ).get(s.id).n;
  const status = n < s.spots ? 'confirmed' : 'waitlisted';
  const ts = nowIso();
  db.prepare('INSERT INTO session_signups (session_id, player_id, status, created_at) VALUES (?, ?, ?, ?)')
    .run(s.id, p.id, status, ts);
  // I'm in is accepting, confirmed or waitlisted — a forwarded link or
  // a brand-new card included — so an outsider is on the crew roster
  // from here, in this same transaction. I'm out never does this.
  addToSourceCrew(s.crew_id, p.id, ts);
  if (status === 'confirmed') addConfirmedToStartedSesh(s, p.id);
  return { session: sessionView(s, p.id) };
}));

/* Decline is a real, persisted RSVP (Larry, Dec 10, 2026: Join /
   Decline at the very top of the invite), not a local hide: the player
   shows under Declined, the sesh leaves their Home/Upcoming, and they
   can change their mind with Join anytime it is still on. Declining a
   confirmed spot promotes the earliest waitlisted player in the same
   transaction. The organizer cannot decline their own sesh — they
   cancel it instead. */
app.post('/api/sessions/:token/decline', (req, res) => sessionAction(req, res, (s, p) => {
  if (s.created_by === p.id) {
    return { httpError: [400, "You organized this sesh, so you can't decline it — cancel it instead."] };
  }
  if (s.cancelled_at) return { httpError: [400, 'This sesh was cancelled, so there is nothing to decline.'] };
  if (sessionIsFinished(s)) {
    return { httpError: [400, 'This sesh is over, so there is nothing to decline.'] };
  }
  const mine = db.prepare(
    'SELECT * FROM session_signups WHERE session_id = ? AND player_id = ?').get(s.id, p.id);
  if (mine && mine.status === 'declined') return { session: sessionView(s, p.id) }; // already declined
  if (mine) db.prepare("UPDATE session_signups SET status = 'declined' WHERE id = ?").run(mine.id);
  else db.prepare("INSERT INTO session_signups (session_id, player_id, status, created_at) VALUES (?, ?, 'declined', ?)")
    .run(s.id, p.id, nowIso());
  // Out after go-live: off the live roster too, unless a game already
  // involves them (the record stays); then the waitlist moves up.
  if (mine && mine.status === 'confirmed') {
    removeFromStartedSeshIfNoGames(s, p.id);
    promoteSessionWaitlist(s.id);
  }
  return { session: sessionView(sessionByToken(s.token), p.id) };
}));

app.post('/api/sessions/:token/leave', (req, res) => sessionAction(req, res, (s, p) => {
  if (s.created_by === p.id) {
    return { httpError: [400, "You organized this sesh, so you can't drop out of it — cancel it instead."] };
  }
  const mine = db.prepare(
    'SELECT * FROM session_signups WHERE session_id = ? AND player_id = ?').get(s.id, p.id);
  if (!mine) return { session: sessionView(s, p.id) }; // already out: no change
  db.prepare('DELETE FROM session_signups WHERE id = ?').run(mine.id);
  // A confirmed spot opening pulls the earliest waitlisted player in,
  // right here in the same transaction. If the sesh already went live,
  // the player who left comes off its roster too — unless a game in it
  // already involves them, because games are part of the record.
  if (mine.status === 'confirmed') {
    removeFromStartedSeshIfNoGames(s, p.id);
    promoteSessionWaitlist(s.id);
  }
  return { session: sessionView(sessionByToken(s.token), p.id) };
}));

app.post('/api/sessions/:token/cancel', (req, res) => sessionAction(req, res, (s, p) => {
  if (s.created_by !== p.id) {
    return { httpError: [403, 'Only the player who organized this sesh can cancel it.'] };
  }
  if (s.cancelled_at) return { session: sessionView(s, p.id) }; // already cancelled
  if (s.started_crew_id) {
    return { httpError: [400, 'This sesh has already started — end the Quick Pickle Sesh instead of cancelling.'] };
  }
  db.prepare('UPDATE sessions SET cancelled_at = ? WHERE id = ?').run(nowIso(), s.id);
  return { session: sessionView(sessionByToken(s.token), p.id) };
}));

/* Game day, by hand: the creator or any confirmed player can start it
   earlier than the one-hour auto-start — the organizer running late
   should not hold up the courts — and it is idempotent while live:
   starting again (or tapping after it went live by itself) returns the
   same sesh. The lifecycle lock is absolute, though: once a scheduled
   sesh is over (scheduled end reached or ended by hand) or expired,
   no manual tap can start or resurrect it. */
app.post('/api/sessions/:token/start', (req, res) => sessionAction(req, res, (s, p) => {
  if (s.cancelled_at) return { httpError: [400, 'This sesh was cancelled, so it cannot be started.'] };
  const mine = db.prepare(
    'SELECT * FROM session_signups WHERE session_id = ? AND player_id = ?').get(s.id, p.id);
  if (s.created_by !== p.id && (!mine || mine.status !== 'confirmed')) {
    return { httpError: [403, 'Only the organizer or a confirmed player can start this sesh.'] };
  }
  const life = sessionLifecycle(s);
  if (life.isOver || life.seshStatus === 'expired') {
    return { httpError: [400, 'This sesh is over, so it cannot be started now.'] };
  }
  if (s.started_crew_id) {
    const crew = db.prepare('SELECT id FROM crews WHERE id = ?').get(s.started_crew_id);
    if (crew) {
      const ts = nowIso();
      db.prepare('INSERT OR IGNORE INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)')
        .run(crew.id, p.id, ts);
      addToSourceCrew(s.crew_id, p.id, ts);
      return { session: sessionView(s, p.id), crewId: crew.id, crews: playerCrews(p.id) };
    }
    db.prepare('UPDATE sessions SET started_crew_id = NULL WHERE id = ?').run(s.id);
    s = sessionByToken(s.token);
  }
  const crewId = convertSessionToSesh(s, p);
  if (!crewId) return { httpError: [500, 'Could not create a join code — try again.'] };
  return { session: sessionView(sessionByToken(s.token), p.id), crewId, crews: playerCrews(p.id) };
}));

/* "Remove from my page" on a scheduled sesh screen: confirmed players
   only, once it is over. Hides the sign-up and, if it started, that
   player's sesh-crew membership too — one player, nobody else. */
app.post('/api/sessions/:token/remove-from-my-page', (req, res) => sessionAction(req, res, (s, p) => {
  const mine = db.prepare(
    'SELECT * FROM session_signups WHERE session_id = ? AND player_id = ?').get(s.id, p.id);
  if (!mine || mine.status !== 'confirmed') {
    return { httpError: [403, 'Only a confirmed player can remove this sesh from their page.'] };
  }
  const life = sessionLifecycle(s);
  if (!life.isOver && life.seshStatus !== 'expired') {
    return { httpError: [400, 'This sesh is still going — it can come off your page once it is over.'] };
  }
  const ts = nowIso();
  db.prepare('UPDATE session_signups SET hidden_at = COALESCE(hidden_at, ?) WHERE id = ?').run(ts, mine.id);
  if (s.started_crew_id) {
    db.prepare('UPDATE crew_members SET hidden_at = COALESCE(hidden_at, ?) WHERE crew_id = ? AND player_id = ?')
      .run(ts, s.started_crew_id, p.id);
  }
  return { removed: true, session: sessionView(sessionByToken(s.token), p.id),
    crews: playerCrews(p.id), seshSessions: playerSeshSessions(p.id) };
}));

/* ---- Sesh organizer admin (Larry, Dec 11, 2026) ----
   Edit a planned sesh before it starts; tidy sign-ups and the waitlist
   while it is still on. The organizer alone, checked here. No member
   approval: removing a sign-up frees the spot and the waitlist moves
   up in the same transaction, and that person can say I'm in again
   with the link. Games and assigned courts are the record and lock
   the people in them. */
const sessionIsoDate = (v) => {
  if (typeof v !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.test(v.trim())) return null;
  const d = new Date(v.trim());
  return Number.isFinite(d.getTime()) ? d : null;
};

app.post('/api/sessions/:token/admin/edit', (req, res) => {
  autoStartDueSessions(); // a due sesh is started first, and started means locked
  const body = req.body || {};
  const p = getPlayer(Number(body.playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const out = tx(() => {
    const s = sessionByToken(req.params.token);
    if (!s) return { httpError: [404, 'That sesh link does not match a scheduled sesh.'] };
    if (s.created_by !== p.id) return { httpError: [403, 'Only the organizer can edit this sesh.'] };
    if (s.cancelled_at) return { httpError: [400, 'This sesh was cancelled, so it cannot be edited.'] };
    if (s.started_crew_id && db.prepare('SELECT 1 FROM crews WHERE id = ?').get(s.started_crew_id)) {
      return { httpError: [400, 'This sesh has already started — its time, place and spots are locked. You can still rename it on the sesh page.'] };
    }
    if (sessionIsFinished(s)) return { httpError: [400, 'This sesh is over, so it cannot be edited.'] };
    for (const field of ['title', 'location', 'note', 'timezone']) {
      if (body[field] !== undefined && body[field] !== null && typeof body[field] !== 'string') {
        return { httpError: [400, 'That sesh could not be read. Check the details and try again.'] };
      }
    }
    const title = body.title === undefined ? s.title : String(body.title || '').trim().replace(/\s+/g, ' ');
    const location = body.location === undefined ? s.location : String(body.location || '').trim().replace(/\s+/g, ' ');
    const note = body.note === undefined ? (s.note || '') : String(body.note || '').trim();
    if (title.length < 2 || title.length > 100) return { httpError: [400, 'Keep the sesh name between 2 and 100 characters.'] };
    if (!location) return { httpError: [400, 'Add where you are playing.'] };
    if (location.length > 160) return { httpError: [400, 'Keep the location under 160 characters.'] };
    if (note.length > 1000) return { httpError: [400, 'Keep the note under 1000 characters.'] };
    const timezone = body.timezone === undefined ? s.timezone : (String(body.timezone || '').trim() || s.timezone);
    if (timezone.length > 64) return { httpError: [400, 'That timezone could not be read.'] };
    try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); }
    catch { return { httpError: [400, 'That timezone could not be read.'] }; }
    const startsAt = body.startsAt === undefined ? new Date(s.starts_at) : sessionIsoDate(body.startsAt);
    const endsAt = body.endsAt === undefined ? new Date(s.ends_at) : sessionIsoDate(body.endsAt);
    if (!startsAt || !endsAt) return { httpError: [400, 'Pick a valid date, start time and end time.'] };
    if (endsAt <= startsAt) return { httpError: [400, 'The end time has to be after the start time.'] };
    if (endsAt - startsAt > SESSION_MAX_MS) return { httpError: [400, 'A sesh can run up to 24 hours.'] };
    if (startsAt.getTime() <= Date.now()) return { httpError: [400, 'That start time has already passed.'] };
    const spots = body.spots === undefined ? s.spots : Number(body.spots);
    if (!Number.isInteger(spots) || spots < 2 || spots > 64) {
      return { httpError: [400, 'Spots must be a whole number between 2 and 64.'] };
    }
    const confirmed = db.prepare(
      "SELECT COUNT(*) AS n FROM session_signups WHERE session_id = ? AND status = 'confirmed'").get(s.id).n;
    if (spots < confirmed) {
      // Never demote people who were told they're in.
      return { httpError: [400, `${confirmed} players are already confirmed, so spots cannot go below ${confirmed}. Remove somebody first if the sesh really shrank.`] };
    }
    if (body.courtsReserved !== undefined && typeof body.courtsReserved !== 'boolean') {
      return { httpError: [400, 'Courts reserved must be true or false.'] };
    }
    const courtCount = body.courtCount === undefined ? s.court_count : Number(body.courtCount);
    if (!Number.isInteger(courtCount) || courtCount < 1 || courtCount > 16) {
      return { httpError: [400, 'Courts must be a whole number between 1 and 16.'] };
    }
    if (s.game_format === 'king_of_court' && courtCount < 2) {
      return { httpError: [400, 'King of the Court needs at least 2 courts.'] };
    }
    db.prepare(
      `UPDATE sessions SET title = ?, location = ?, note = ?, starts_at = ?, ends_at = ?,
         timezone = ?, spots = ?, courts_reserved = ?, court_count = ? WHERE id = ?`
    ).run(title, location, note, startsAt.toISOString(), endsAt.toISOString(), timezone,
      spots, body.courtsReserved === undefined ? s.courts_reserved : (body.courtsReserved ? 1 : 0),
      courtCount, s.id);
    promoteSessionWaitlist(s.id); // more spots: the line moves up right here
    return { id: s.id };
  });
  if (out.httpError) return bad(res, out.httpError[0], out.httpError[1]);
  autoStartDueSessions(); // moved into the final hour? It goes live, like a new sesh
  const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(out.id);
  res.json({ session: sessionView(s, p.id) });
});

/* One roster endpoint: remove / up / down / to-waitlist / to-confirmed.
   Sign-up row ids ARE the line, so up/down swaps two adjacent waitlist
   ids (through a negative temp) and every reader keeps reading order
   the one way it always has. */
app.post('/api/sessions/:token/admin/roster', (req, res) => sessionAction(req, res, (s, p) => {
  if (s.created_by !== p.id) return { httpError: [403, 'Only the organizer can manage this roster.'] };
  if (s.cancelled_at) return { httpError: [400, 'This sesh was cancelled.'] };
  if (sessionIsFinished(s)) return { httpError: [400, 'This sesh is over — its roster is the record.'] };
  const body = req.body || {};
  const action = String(body.action || '');
  if (!['remove', 'up', 'down', 'to-waitlist', 'to-confirmed'].includes(action)) {
    return { httpError: [400, 'That roster change could not be read.'] };
  }
  const row = db.prepare('SELECT * FROM session_signups WHERE session_id = ? AND player_id = ?')
    .get(s.id, Number(body.memberId));
  if (!row || row.status === 'declined') return { httpError: [400, 'That player is not signed up for this sesh.'] };
  if (row.player_id === s.created_by) return { httpError: [400, 'The organizer stays in — cancel the sesh instead.'] };
  const roundsUp = isFormatSession(s) && formatRoundsStarted(s.id);
  const inRecord = !!(s.started_crew_id && playerHasCrewGame(s.started_crew_id, row.player_id)) ||
    !!db.prepare(
      `SELECT 1 FROM format_matches m JOIN format_rounds r ON r.id = m.round_id
       WHERE r.session_id = ? AND (m.a1 = ? OR m.a2 = ? OR m.b1 = ? OR m.b2 = ?) LIMIT 1`
    ).get(s.id, row.player_id, row.player_id, row.player_id, row.player_id);

  if (action === 'up' || action === 'down') {
    if (row.status !== 'waitlisted') return { httpError: [400, 'Only the waitlist has an order to move.'] };
    const line = db.prepare(
      "SELECT * FROM session_signups WHERE session_id = ? AND status = 'waitlisted' ORDER BY id ASC").all(s.id);
    const i = line.findIndex(r => r.id === row.id);
    const other = line[action === 'up' ? i - 1 : i + 1];
    if (!other) return { session: sessionView(s, p.id) }; // already at that end
    db.prepare('UPDATE session_signups SET id = ? WHERE id = ?').run(-row.id, row.id);
    db.prepare('UPDATE session_signups SET id = ? WHERE id = ?').run(row.id, other.id);
    db.prepare('UPDATE session_signups SET id = ? WHERE id = ?').run(other.id, -row.id);
    return { session: sessionView(sessionByToken(s.token), p.id) };
  }
  if (row.status === 'confirmed' && (roundsUp || inRecord) && action !== 'to-confirmed') {
    return { httpError: [400, 'Rounds or games are already under way with that player, so they stay on this sesh. Leave them out of the next round instead.'] };
  }
  if (action === 'remove') {
    db.prepare('DELETE FROM session_signups WHERE id = ?').run(row.id);
    if (row.status === 'confirmed') {
      removeFromStartedSeshIfNoGames(s, row.player_id);
      promoteSessionWaitlist(s.id);
    }
  } else if (action === 'to-waitlist') {
    if (row.status !== 'confirmed') return { httpError: [400, 'That player is not confirmed.'] };
    const waiting = db.prepare(
      "SELECT COUNT(*) AS n FROM session_signups WHERE session_id = ? AND status = 'waitlisted'").get(s.id).n;
    if (!waiting) return { httpError: [400, 'Nobody is waiting, so there is no waitlist to move them to — remove them instead.'] };
    // Fresh row = back of the line, then the front of the line takes the spot.
    db.prepare('DELETE FROM session_signups WHERE id = ?').run(row.id);
    db.prepare("INSERT INTO session_signups (session_id, player_id, status, created_at) VALUES (?, ?, 'waitlisted', ?)")
      .run(s.id, row.player_id, nowIso());
    removeFromStartedSeshIfNoGames(s, row.player_id);
    promoteSessionWaitlist(s.id);
  } else if (action === 'to-confirmed') {
    if (row.status !== 'waitlisted') return { httpError: [400, 'That player is not on the waitlist.'] };
    const n = db.prepare(
      "SELECT COUNT(*) AS n FROM session_signups WHERE session_id = ? AND status = 'confirmed'").get(s.id).n;
    if (n >= s.spots) return { httpError: [400, 'The sesh is full — move somebody out first, or add a spot.'] };
    db.prepare("UPDATE session_signups SET status = 'confirmed' WHERE id = ?").run(row.id);
    addToSourceCrew(s.crew_id, row.player_id);
    addConfirmedToStartedSesh(s, row.player_id);
  }
  return { session: sessionView(sessionByToken(s.token), p.id) };
}));

/* Everything still ahead of a player: sessions they organized, signed
   up for (confirmed or waitlisted), or — since Dec 11 — were invited
   to with their crew, answered or not, so the I'm in / I'm out is on
   Home with no text required. Larry, Dec 10, 2026: a cancelled or
   ended sesh gets OUT of Home/Upcoming immediately, for the organizer
   and everybody signed up — cancelled, scheduled end time reached
   (ends_at is stored in UTC, so this is timezone-proof; the session
   timezone is display-only), or started and its Quick Pickle Sesh ended
   early. The one exception is a format sesh with rounds under way,
   which is still in progress past its scheduled end until the
   organizer ends it. Declined and removed-from-my-page seshes stay
   off. Nothing is deleted: games, ratings and history stay, and the
   invite link still shows the cancelled/ended status. */
app.get('/api/players/:id/sessions', (req, res) => {
  autoStartDueSessions();
  const p = getPlayer(Number(req.params.id));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const rows = playerSessionCandidates(p.id).filter(s => {
    if (sessionIsFinished(s)) return false;
    const a = sessionAudience(s, p.id);
    if (a.hidden || a.status === 'declined') return false;
    return a.isOrganizer || a.status === 'confirmed' ||
      a.status === 'waitlisted' || a.invitedCrewMember;
  });
  res.json({ sessions: rows.map(s => sessionView(s, p.id)) });
});

/* Add to calendar: a plain .ics anyone with the link can download. Times
   go out in UTC, text is escaped, long lines are folded, and the UID is
   the session token, so re-downloading updates the same calendar event. */
app.get('/api/sessions/:token/calendar', (req, res) => {
  const s = sessionByToken(req.params.token);
  if (!s) return bad(res, 404, 'That sesh link does not match a scheduled sesh.');
  const utc = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (v) => String(v || '')
    .replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
  const fold = (line) => {
    const out = [];
    let cur = '';
    for (const ch of line) {
      if (Buffer.byteLength(cur + ch) > 73) { out.push(cur); cur = ' '; }
      cur += ch;
    }
    out.push(cur);
    return out.join('\r\n');
  };
  const organizer = getPlayer(s.created_by);
  const description = [
    s.note || '',
    organizer ? `Organizer: ${organizer.name}` : '',
    s.courts_reserved ? 'Courts reserved.' : '',
    `${s.spots} spots. Games logged in PPI.`,
  ].filter(Boolean).join('\n');
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//PPI//Scheduled sesh//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${s.token}@ppbr.onrender.com`,
    `DTSTAMP:${utc(nowIso())}`,
    `DTSTART:${utc(s.starts_at)}`,
    `DTEND:${utc(s.ends_at)}`,
    `SUMMARY:${esc(s.title)}`,
    `LOCATION:${esc(s.location)}`,
    `DESCRIPTION:${esc(description)}`,
    `STATUS:${s.cancelled_at ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].map(fold).join('\r\n') + '\r\n';
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="ppi-sesh.ics"');
  res.send(ics);
});

/* ---------------- QR code ---------------- */

app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '');
  if (!text || text.length > 500) return bad(res, 400, 'Missing text.');
  try {
    const png = await QRCode.toBuffer(text, { type: 'png', width: 480, margin: 2 });
    res.type('png').send(png);
  } catch (e) {
    bad(res, 500, 'Could not generate QR code.');
  }
});

/* ---------------- invite share previews ----------------
 * A texted invite link previews as its OWN picture (Larry, Dec 10,
 * 2026) — same badge card for all three: a scheduled sesh
 * (/sesh/:token, title/date/location/host, NO spot count: spots are
 * live on the page and previews get cached), general PPI sign-up
 * (/join), and a crew (/join/:code, crew name built in). Unknown
 * tokens/codes and any render failure fall back to the generic PPI
 * card, never an error page. */

const invitePngCache = new Map(); // details-key -> PNG; details rarely change
function sendInvitePng(res, key, render) {
  try {
    let png = invitePngCache.get(key);
    if (!png) {
      png = render();
      if (invitePngCache.size >= 100) invitePngCache.clear();
      invitePngCache.set(key, png);
    }
    res.set('Cache-Control', 'public, max-age=300');
    res.type('png').send(png);
  } catch (e) {
    console.error('invite image render failed:', e && e.message);
    res.sendFile(path.join(__dirname, 'public', 'og-image.png'));
  }
}

let indexTemplate = null;
function requestOrigin(req) {
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  return `${proto === 'http' ? 'http' : 'https'}://${req.get('host')}`;
}
function sendPreviewPage(res, { title, description, url, image }) {
  try {
    if (!indexTemplate) {
      indexTemplate = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    }
    const setMeta = (html, attr, key, value) => html.replace(
      new RegExp(`(<meta ${attr}="${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" content=")[^"]*(">)`),
      `$1${escXml(value)}$2`);
    let html = indexTemplate.replace(/<title>[^<]*<\/title>/, `<title>${escXml(title)}</title>`);
    html = setMeta(html, 'name', 'description', description);
    html = setMeta(html, 'property', 'og:title', title);
    html = setMeta(html, 'property', 'og:description', description);
    html = setMeta(html, 'property', 'og:url', url);
    html = setMeta(html, 'property', 'og:image', image);
    html = setMeta(html, 'name', 'twitter:title', title);
    html = setMeta(html, 'name', 'twitter:description', description);
    html = setMeta(html, 'name', 'twitter:image', image);
    res.type('html').send(html);
  } catch (e) {
    console.error('invite preview page failed:', e && e.message);
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
}

function sessionInviteDetails(s) {
  const organizer = getPlayer(s.created_by);
  return {
    title: (s.title && s.title.trim()) || 'Pickup sesh',
    when: formatSessionWhen(s),
    location: s.location || '',
    host: organizer ? organizer.name : '',
    cancelled: !!s.cancelled_at,
  };
}

app.get('/sesh/:token/invite.png', (req, res) => {
  const s = sessionByToken(req.params.token);
  if (!s) return res.sendFile(path.join(__dirname, 'public', 'og-image.png'));
  const details = sessionInviteDetails(s);
  sendInvitePng(res, `sesh:${JSON.stringify(details)}`, () => renderInvitePng(details));
});

app.get('/sesh/:token', (req, res) => {
  const s = sessionByToken(req.params.token);
  if (!s) return res.sendFile(path.join(__dirname, 'public', 'index.html'));
  const d = sessionInviteDetails(s);
  const url = `${requestOrigin(req)}/sesh/${encodeURIComponent(s.token)}`;
  sendPreviewPage(res, {
    title: d.cancelled ? `This sesh was cancelled — ${d.title}` : `You’re invited to the sesh! ${d.title}`,
    description: `${d.when}${d.location ? ` · ${d.location}` : ''}. ` +
      (d.cancelled ? 'This sesh was cancelled.' : 'Tap to claim your spot.'),
    url, image: `${url}/invite.png`,
  });
});

/* General sign-up invite: you're being invited to PPI itself. */
app.get('/join/invite.png', (req, res) => {
  sendInvitePng(res, 'join:general', () => renderJoinInvitePng());
});
app.get('/join', (req, res) => {
  const url = `${requestOrigin(req)}/join`;
  sendPreviewPage(res, {
    title: 'You’re invited to PPI!',
    description: 'The rating system built for everyday pickleball players. Tap to create your player card.',
    url, image: `${url}/invite.png`,
  });
});

/* Crew invite: this particular crew, by name, on PPI. A Quick Pickle
   Sesh join code says sesh instead, and an ended one says so. */
const crewByJoinCode = (code) =>
  db.prepare('SELECT * FROM crews WHERE UPPER(join_code) = UPPER(?)').get(String(code || '').trim());

app.get('/join/:code/invite.png', (req, res) => {
  const crew = crewByJoinCode(req.params.code);
  if (!crew) return res.sendFile(path.join(__dirname, 'public', 'og-image.png'));
  const details = { name: crew.name, kind: crew.kind || 'crew', ended: !!crew.ended_at };
  sendInvitePng(res, `crew:${JSON.stringify(details)}`, () => renderCrewInvitePng(details));
});
app.get('/join/:code', (req, res) => {
  const crew = crewByJoinCode(req.params.code);
  if (!crew) return res.sendFile(path.join(__dirname, 'public', 'index.html'));
  const sesh = crew.kind === 'sesh';
  const url = `${requestOrigin(req)}/join/${encodeURIComponent(crew.join_code)}`;
  sendPreviewPage(res, {
    title: crew.ended_at ? `This sesh has ended — ${crew.name}`
      : `You’re invited to the ${sesh ? 'sesh' : 'crew'}! ${crew.name}`,
    description: `${crew.name} on PPI. ` +
      (crew.ended_at ? 'This sesh has ended.' : `Tap to join the ${sesh ? 'sesh' : 'crew'}.`),
    url, image: `${url}/invite.png`,
  });
});

/* ---------------- pages ---------------- */

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

/* Seshes go live by themselves: one sweep at boot (catching up a
   restart that slept through go-live time, as long as the sesh is not
   over), then every 30 seconds. Lazy sweeps on the crew/Upcoming/sesh
   reads cover the gaps, so no external cron is needed on Render. */
autoStartDueSessions();
setInterval(autoStartDueSessions, SESSION_AUTO_START_SWEEP_MS).unref();

// Back up on boot if the newest verified copy is at least a day old (or
// there is none), then check hourly. Failures only log; the site still boots.
backups.start();

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`PPBR listening on port ${PORT}`);
});
