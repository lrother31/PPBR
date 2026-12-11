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
const { db, nowIso } = require('./lib/db');
const { computeDeltas, round3 } = require('./lib/engine');
const { escXml, formatSessionWhen, renderInvitePng, renderJoinInvitePng, renderCrewInvitePng } = require('./lib/session-invite');

const app = express();
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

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
  res.json({ player: publicPlayer(p), crews: playerCrews(p.id), seshSessions: playerSeshSessions(p.id) });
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
    db.prepare('DELETE FROM rating_history WHERE player_id = ?').run(target.id);
    const ts = nowIso();
    for (const cid of crewIds) {
      db.prepare('INSERT OR IGNORE INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(cid, target.id, ts);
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
   Regular crews have no lifecycle and never expire. All times UTC. */
function crewSeshLifecycle(crew, now = Date.now()) {
  if (!crew || crew.kind !== 'sesh') return null;
  const session = db.prepare('SELECT * FROM sessions WHERE started_crew_id = ?').get(crew.id) || null;
  let overAt = null, basis = null;
  if (crew.ended_at) {
    overAt = basis = crew.ended_at;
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
    scheduledStartsAt: session ? session.starts_at : null,
    scheduledEndsAt: session ? session.ends_at : null,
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

/* A player's crews, with kind (crew | sesh), creator and member count —
   powers the stacked Crew tab and the Log game picker. A sesh this
   player removed from their own page, and any sesh past its 24-hour
   window, is excluded here on the server; regular crews always stay. */
function playerCrews(playerId) {
  return db.prepare(`SELECT c.*, c.join_code AS joinCode, c.created_by AS createdBy, c.ended_at AS endedAt,
      c.created_at AS createdAt, c.show_awards AS showAwards, m.show_awards AS myShowAwards,
      (SELECT COUNT(*) FROM crew_members mm WHERE mm.crew_id = c.id) AS memberCount
    FROM crews c JOIN crew_members m ON m.crew_id = c.id
    WHERE m.player_id = ? AND m.hidden_at IS NULL ORDER BY c.id`).all(playerId)
    .map(c => {
      const life = crewSeshLifecycle(c);
      return {
        id: c.id, name: c.name, joinCode: c.joinCode, kind: c.kind,
        createdBy: c.createdBy, endedAt: c.endedAt, createdAt: c.createdAt,
        showAwards: c.showAwards !== 0, myShowAwards: c.myShowAwards !== 0,
        memberCount: c.memberCount,
        ...(life || { seshStatus: null, isOver: false, overAt: null, expiresAt: null,
          scheduledStartsAt: null, scheduledEndsAt: null }),
      };
    })
    .filter(c => c.seshStatus !== 'expired');
}

/* Scheduled seshes for the top of the Crew tab that are NOT already
   represented by a started Quick Pickle Sesh crew: pending ones the
   player hosts or is confirmed in (never waitlisted/out/cancelled),
   plus a never-started sesh still inside its 24-hour over window.
   Once a sesh starts, its crew row is the one and only entry. */
function playerSeshSessions(playerId) {
  return db.prepare(
    `SELECT s.* FROM sessions s
     JOIN session_signups su ON su.session_id = s.id
     WHERE su.player_id = ? AND su.status = 'confirmed' AND su.hidden_at IS NULL
       AND s.cancelled_at IS NULL
       AND (s.started_crew_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM crews c WHERE c.id = s.started_crew_id))
     ORDER BY s.starts_at ASC, s.id ASC`
  ).all(playerId)
    .filter(s => sessionLifecycle(s).seshStatus !== 'expired')
    .map(s => sessionView(s, playerId));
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
  const { playerId, name, kind, showAwards } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  if (showAwards !== undefined && typeof showAwards !== 'boolean') {
    return bad(res, 400, 'Show awards must be true or false.');
  }
  const k = kind === 'sesh' ? 'sesh' : 'crew';
  // Same show/hide choice for a regular crew and a Quick Pickle Sesh
  // (Larry, Dec 10, 2026); omitted defaults ON.
  const crewShowAwards = showAwards === undefined ? 1 : (showAwards ? 1 : 0);
  let clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (k === 'crew' && clean.length < 2) return bad(res, 400, 'Give your crew a name (at least 2 characters).');
  if (clean.length > 48) clean = clean.slice(0, 48);
  if (!clean) {
    const label = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Phoenix', month: 'short', day: 'numeric' }).format(new Date());
    clean = `Quick Pickle Sesh — ${label}`;
  }
  const code = uniqueCrewJoinCode(clean);
  if (!code) return bad(res, 500, 'Could not create a join code — try again.');
  const ts = nowIso();
  const crewId = tx(() => {
    const info = db.prepare('INSERT INTO crews (name, join_code, created_at, created_by, kind, show_awards) VALUES (?, ?, ?, ?, ?, ?)')
      .run(clean, code, ts, p.id, k, crewShowAwards);
    const id = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(id, p.id, ts);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, p.id, 'join', k === 'sesh' ? `${p.name} started this Quick Pickle Sesh` : `${p.name} created ${clean}`, ts);
    return id;
  });
  const crews = playerCrews(p.id);
  res.status(201).json({ crew: crews.find(c => c.id === crewId), crews });
});

/* Awards visibility for a regular crew or a Quick Pickle Sesh. This is
   display only: games still count and the crew-detail API still computes
   every award (daily cards, history, and a sesh's breakdown), so turning a
   setting back on brings the same awards straight back. The group-wide
   choice belongs to the current-member creator alone (a seeded crew with no
   creator therefore has no group-wide editor); the personal choice belongs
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
  if (!crew.created_by || crew.created_by !== p.id) {
    return bad(res, 403, `Only the player who created this ${noun} can change awards for the whole ${noun}.`);
  }
  db.prepare('UPDATE crews SET show_awards = ? WHERE id = ?').run(showAwards ? 1 : 0, crew.id);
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
  if (crew.created_by !== p.id) return bad(res, 403, 'Only the player who started this sesh can end it.');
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

/* Delete a crew or sesh outright: only its creator, and only while it has
   no games logged — a crew with games is part of the other players'
   records, so it stays (a sesh can be ended instead). Built for clearing
   out test crews. */
app.delete('/api/crews/:id', (req, res) => {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const { playerId } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  if (crew.created_by !== p.id) return bad(res, 403, 'Only the player who created this crew can delete it.');
  const gameCount = db.prepare('SELECT COUNT(*) AS n FROM games WHERE crew_id = ?').get(crew.id).n;
  if (gameCount > 0) return bad(res, 400, "This crew has games logged in it, so it can't be deleted — those games are part of the other players' records.");
  tx(() => {
    // A scheduled session must never block the deletion: unlink it from
    // this crew (and, if this was the sesh it started, let it start fresh).
    db.prepare('UPDATE sessions SET crew_id = NULL WHERE crew_id = ?').run(crew.id);
    db.prepare('UPDATE sessions SET started_crew_id = NULL WHERE started_crew_id = ?').run(crew.id);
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
  tx(() => {
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, p.id, 'join', `${p.name} left the ${crew.kind === 'sesh' ? 'sesh' : 'crew'}`, nowIso());
    db.prepare('DELETE FROM crew_members WHERE crew_id = ? AND player_id = ?').run(crew.id, p.id);
  });
  res.json({ left: true, crews: playerCrews(p.id) });
});

app.post('/api/crews/join', (req, res) => {
  const { playerId, code } = req.body || {};
  const p = getPlayer(Number(playerId));
  if (!p) return bad(res, 404, 'Player not found.');
  if (!code || !String(code).trim()) return bad(res, 400, 'Enter a crew join code.');
  const crew = db.prepare('SELECT * FROM crews WHERE UPPER(join_code) = UPPER(?)').get(String(code).trim());
  if (!crew) return bad(res, 404, "That join code doesn't match a crew. Check it and try again.");
  const existing = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, p.id);
  if (existing) return res.json({ crew: { id: crew.id, name: crew.name, joinCode: crew.join_code }, alreadyMember: true });
  const ts = nowIso();
  tx(() => {
    db.prepare('INSERT INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(crew.id, p.id, ts);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, p.id, 'join', `${p.name} joined ${crew.name}`, ts);
  });
  res.status(201).json({ crew: { id: crew.id, name: crew.name, joinCode: crew.join_code }, alreadyMember: false });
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

  res.json({ crew: { id: crew.id, name: crew.name, joinCode: crew.join_code, kind: crew.kind || 'crew', createdBy: crew.created_by || null, endedAt: crew.ended_at || null, createdAt: crew.created_at, showAwards: crew.show_awards !== 0, ...(crewSeshLifecycle(crew) || { seshStatus: null, isOver: false, overAt: null, expiresAt: null, scheduledStartsAt: null, scheduledEndsAt: null }) }, myShowAwards, roster, activity, dailyMovers, surgeToday, dailyPickles, dailyGherkins, dailyWinners, dailyAlmost, awardHistory, seshAwards });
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
  if (existing) return res.json({ player: publicPlayer(member), alreadyMember: true });
  // Directory-era rule (Dec 9, 2026): the Players tab makes every
  // cardholder findable, so a crew member can add ANY cardholder to a
  // crew they belong to — no shared-crew requirement anymore. The
  // adder must still be a member of the target crew (checked above).
  const ts = nowIso();
  db.prepare('INSERT INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(crew.id, member.id, ts);
  db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(crew.id, member.id, 'join', `${member.name} was added to ${crew.name} by ${adder.name}`, ts);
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

const sessionByToken = (token) =>
  db.prepare('SELECT * FROM sessions WHERE token = ?').get(String(token || ''));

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
  const info = db.prepare(
    "INSERT INTO crews (name, join_code, created_at, created_by, kind, show_awards) VALUES (?, ?, ?, ?, 'sesh', 1)"
  ).run(name, code, ts, s.created_by);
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
       WHERE s.cancelled_at IS NULL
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
  if (!s || s.cancelled_at || sessionStartedEndedAt(s) || Date.now() >= new Date(s.ends_at).getTime()) return;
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

  // Recommended/suggested PPI range removed (Larry, Dec 10, 2026): the
  // columns stay dormant for old rows, but new sessions never set them,
  // whatever a stale client sends.
  const suggestedMin = null, suggestedMax = null;

  let crewId = null;
  if (!(body.crewId === undefined || body.crewId === null || body.crewId === '')) {
    crewId = Number(body.crewId);
    const crew = Number.isInteger(crewId)
      ? db.prepare('SELECT * FROM crews WHERE id = ?').get(crewId) : null;
    if (!crew) return bad(res, 404, 'Crew not found.');
    const member = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?')
      .get(crew.id, p.id);
    if (!member) return bad(res, 403, 'You are not a member of that crew.');
  }

  const title = titleIn || defaultSessionTitle(startsAt, timezone);
  const ts = nowIso();
  const sessionId = tx(() => {
    let token = null;
    for (let i = 0; i < 8 && !token; i++) {
      const cand = crypto.randomBytes(32).toString('base64url');
      if (!sessionByToken(cand)) token = cand;
    }
    if (!token) throw new Error('session token collision');
    const info = db.prepare(
      `INSERT INTO sessions (token, title, location, note, starts_at, ends_at, timezone,
         spots, courts_reserved, suggested_min, suggested_max, crew_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(token, title, location, note, startsAt.toISOString(), endsAt.toISOString(), timezone,
      spots, body.courtsReserved ? 1 : 0, suggestedMin, suggestedMax, crewId, p.id, ts);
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
  if (existing && existing.status !== 'declined') return { session: sessionView(s, p.id) }; // duplicate join: no change
  if (s.cancelled_at) return { httpError: [400, 'This sesh was cancelled, so sign-up is closed.'] };
  if (sessionStartedEndedAt(s) || Date.now() >= new Date(s.ends_at).getTime()) {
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
  db.prepare('INSERT INTO session_signups (session_id, player_id, status, created_at) VALUES (?, ?, ?, ?)')
    .run(s.id, p.id, status, nowIso());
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
  if (sessionStartedEndedAt(s) || Date.now() >= new Date(s.ends_at).getTime()) {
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
      db.prepare('INSERT OR IGNORE INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)')
        .run(crew.id, p.id, nowIso());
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

/* Everything still ahead of a player: sessions they organized or signed
   up for (confirmed or waitlisted). Larry, Dec 10, 2026: a cancelled or
   ended sesh gets OUT of Home/Upcoming immediately, for the organizer
   and everybody signed up — cancelled, scheduled end time reached
   (ends_at is stored in UTC, so this is timezone-proof; the session
   timezone is display-only), or started and its Quick Pickle Sesh ended
   early. A sesh in progress right now stays, so people can start it and
   log games. Nothing is deleted: games, ratings and history stay, and
   the invite link still shows the cancelled/ended status. */
app.get('/api/players/:id/sessions', (req, res) => {
  autoStartDueSessions();
  const p = getPlayer(Number(req.params.id));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const rows = db.prepare(
    `SELECT s.* FROM sessions s
     WHERE s.ends_at > ?
       AND s.cancelled_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM crews c WHERE c.id = s.started_crew_id AND c.ended_at IS NOT NULL)
       AND (s.created_by = ? OR EXISTS (
         SELECT 1 FROM session_signups su WHERE su.session_id = s.id AND su.player_id = ? AND su.status IN ('confirmed', 'waitlisted')))
     ORDER BY s.starts_at ASC, s.id ASC`
  ).all(nowIso(), p.id, p.id);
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
    description: 'The rating system built for pickup pickleball. Tap to create your player card.',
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
    description: `${crew.name} on PPI — Pickup Pickleball Index. ` +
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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`PPBR listening on port ${PORT}`);
});
