'use strict';
/**
 * PPBR (Pickup Pickleball Rating) — standalone pilot server.
 * Express + SQLite (node:sqlite). Serves the mobile web UI from /public and a
 * small JSON API. Single service; listens on process.env.PORT (default 3000).
 */
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const { db, nowIso } = require('./lib/db');
const { computeDeltas, round3 } = require('./lib/engine');

const app = express();
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const VETO_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h from when the score is ENTERED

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
    createdAt: p.created_at,
  };
}

function validDupr(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1.0 && n <= 8.5;
}

/* ---------------- bootstrap / crews ---------------- */

app.get('/api/bootstrap', (req, res) => {
  const crews = db.prepare(`
    SELECT c.id, c.name, c.join_code AS joinCode,
           (SELECT COUNT(*) FROM crew_members m WHERE m.crew_id = c.id) AS memberCount
    FROM crews c ORDER BY c.id`).all();
  const playerCount = db.prepare('SELECT COUNT(*) AS n FROM players WHERE removed_at IS NULL').get().n;
  res.json({ crews, playerCount });
});

const phoneDigits = (v) => String(v || '').replace(/\D/g, '').replace(/^1(\d{10})$/, '$1');

app.post('/api/players', (req, res) => {
  const { name, officialDupr, duprId, phone } = req.body || {};
  if (!name || !String(name).trim()) return bad(res, 400, 'Please enter your name.');
  if (!validDupr(officialDupr)) return bad(res, 400, 'Please enter your official DUPR (a number like 3.85).');
  if (phoneDigits(phone).length < 7) return bad(res, 400, 'Please enter your phone number — it is how you get your card back on any phone or browser.');
  const dupr = round3(Number(officialDupr));
  const ts = nowIso();
  const info = db.prepare(
    'INSERT INTO players (name, official_dupr, dupr_id, phone, ppbr, baseline_ppbr, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(String(name).trim(), dupr, duprId ? String(duprId).trim() : null, phone ? String(phone).trim() : null, dupr, dupr, ts);
  const id = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, NULL, ?, NULL, ?, ?, ?)')
    .run(id, 'baseline', dupr, 'Starting baseline from official DUPR', ts);
  res.status(201).json({ player: publicPlayer(getPlayer(id)) });
});

/* Reclaim an existing card on a new phone/browser: match by DUPR ID and/or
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
    db.prepare('DELETE FROM rating_history WHERE player_id = ?').run(p.id);
    db.prepare('DELETE FROM checkins WHERE player_id = ?').run(p.id);
    db.prepare('DELETE FROM crew_members WHERE player_id = ?').run(p.id);
    db.prepare('DELETE FROM activity WHERE player_id = ?').run(p.id);
    db.prepare("UPDATE players SET name = 'Former player', phone = NULL, dupr_id = NULL, photo = NULL, removed_at = ? WHERE id = ?")
      .run(ts, p.id);
  });
  res.json({ removed: true });
});

app.get('/api/players/:id', (req, res) => {
  const p = getPlayer(Number(req.params.id));
  if (!p || p.removed_at) return bad(res, 404, 'Player not found.');
  const crews = db.prepare(
    'SELECT c.id, c.name, c.join_code AS joinCode FROM crews c JOIN crew_members m ON m.crew_id = c.id WHERE m.player_id = ? ORDER BY c.id'
  ).all(p.id);
  res.json({ player: publicPlayer(p), crews });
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
  if (!validDupr(officialDupr)) return bad(res, 400, 'Enter your current official DUPR (a number like 3.85).');
  const dupr = round3(Number(officialDupr));
  const ts = nowIso();
  tx(() => {
    db.prepare('UPDATE players SET official_dupr = ?, ppbr = ?, baseline_ppbr = ? WHERE id = ?')
      .run(dupr, dupr, dupr, p.id);
    db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?)')
      .run(p.id, 'rebaseline', p.ppbr, dupr, 'Rebaselined to current official DUPR', ts);
    const crews = db.prepare('SELECT crew_id FROM crew_members WHERE player_id = ?').all(p.id);
    for (const c of crews) {
      db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(c.crew_id, p.id, 'rebaseline', `${p.name} rebaselined to their official DUPR (${dupr.toFixed(2)})`, ts);
    }
  });
  res.json({ player: publicPlayer(getPlayer(p.id)) });
});

/* ---------------- crew join / roster ---------------- */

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
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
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
  const cutoff30 = phxDay(new Date(Date.now() - 29 * 86400000).toISOString()); // award-history window
  const memberIds = new Set(roster.map(r => r.id));
  const hist = db.prepare(
    "SELECT player_id, game_id, type, ppbr_before, ppbr_after, created_at FROM rating_history WHERE type IN ('game', 'veto_reversal') ORDER BY created_at ASC, id ASC"
  ).all();
  const byDay = new Map();
  for (const h of hist) {
    if (!memberIds.has(h.player_id)) continue;
    const day = phxDay(h.created_at);
    if (day < cutoff30) continue;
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
    if (day < cutoff30) continue;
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
    if (day < cutoff30) continue;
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
     last 30 days, newest first. A day appears if it had any award. */
  const allDays = new Set([...pimpByDay.keys(), ...limpByDay.keys(), ...picklesByDay.keys(), ...winnerByDay.keys(), ...almostByDay.keys()]);
  const awardHistory = [...allDays].sort((a, b) => b.localeCompare(a)).map(date => ({
    date,
    pimp: pimpByDay.get(date) || null,
    limp: limpByDay.get(date) || null,
    pickles: picklesByDay.get(date) || [],
    winner: winnerByDay.get(date) || null,
    almost: almostByDay.get(date) || null,
  }));

  res.json({ crew: { id: crew.id, name: crew.name, joinCode: crew.join_code }, roster, activity, dailyMovers, surgeToday, dailyPickles, dailyGherkins, dailyWinners, dailyAlmost, awardHistory });
});

// Courtside quick-add: create a brand-new player AND put them in this crew.
// Duplicate prevention: same name (case-insensitive) already in the crew -> return them instead.
app.post('/api/crews/:id/quickadd', (req, res) => {
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(req.params.id));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const { name, officialDupr } = req.body || {};
  if (!name || !String(name).trim()) return bad(res, 400, 'Enter the player\'s name.');
  if (!validDupr(officialDupr)) return bad(res, 400, 'Enter their official DUPR (a number like 3.85).');
  const clean = String(name).trim();
  const dup = db.prepare(`
    SELECT p.* FROM players p JOIN crew_members m ON m.player_id = p.id
    WHERE m.crew_id = ? AND LOWER(p.name) = LOWER(?)`).get(crew.id, clean);
  if (dup) return res.json({ player: publicPlayer(dup), existing: true });
  const dupr = round3(Number(officialDupr));
  const ts = nowIso();
  const id = tx(() => {
    const info = db.prepare(
      'INSERT INTO players (name, official_dupr, ppbr, baseline_ppbr, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(clean, dupr, dupr, dupr, ts);
    const pid = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, NULL, ?, NULL, ?, ?, ?)')
      .run(pid, 'baseline', dupr, 'Starting baseline from official DUPR (added courtside)', ts);
    db.prepare('INSERT INTO crew_members (crew_id, player_id, joined_at) VALUES (?, ?, ?)').run(crew.id, pid, ts);
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, pid, 'join', `${clean} was added to ${crew.name}`, ts);
    return pid;
  });
  res.status(201).json({ player: publicPlayer(getPlayer(id)), existing: false });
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
    createdAt: g.created_at, vetoExpiresAt: expiresAt,
    myDelta: move ? move.delta : null,
    canVeto: g.status === 'counted' && isPlayer && Date.now() < new Date(expiresAt).getTime(),
  };
}

app.post('/api/games', (req, res) => {
  const { crewId, submittedBy, partnerId, opp1Id, opp2Id, scoreMine, scoreOpp } = req.body || {};
  const crew = db.prepare('SELECT * FROM crews WHERE id = ?').get(Number(crewId));
  if (!crew) return bad(res, 404, 'Crew not found.');
  const me = getPlayer(Number(submittedBy));
  const partner = getPlayer(Number(partnerId));
  const o1 = getPlayer(Number(opp1Id));
  const o2 = getPlayer(Number(opp2Id));
  if (!me || !partner || !o1 || !o2) return bad(res, 400, 'Pick your partner and both opponents first.');
  const ids = [me.id, partner.id, o1.id, o2.id];
  if (new Set(ids).size !== 4) return bad(res, 400, 'The four players in a game must all be different people.');
  const sm = Number(scoreMine), so = Number(scoreOpp);
  if (!Number.isInteger(sm) || !Number.isInteger(so) || sm < 0 || so < 0 || sm > 99 || so > 99) {
    return bad(res, 400, 'Enter both scores.');
  }
  if (sm === so) return bad(res, 400, 'A pickleball game can\'t end in a tie — check the score.');
  for (const id of ids) {
    const m = db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND player_id = ?').get(crew.id, id);
    if (!m) return bad(res, 400, 'All four players must be in this crew.');
  }
  const deltas = computeDeltas({ a1: me, a2: partner, b1: o1, b2: o2 }, sm, so);
  const ts = nowIso();
  const gameId = tx(() => {
    const info = db.prepare(
      'INSERT INTO games (crew_id, a1, a2, b1, b2, score_a, score_b, submitted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(crew.id, me.id, partner.id, o1.id, o2.id, sm, so, me.id, ts);
    const gid = Number(info.lastInsertRowid);
    for (const p of [me, partner, o1, o2]) {
      const d = round3(deltas[p.id]);
      const after = round3(p.ppbr + d);
      db.prepare('INSERT INTO game_moves (game_id, player_id, delta) VALUES (?, ?, ?)').run(gid, p.id, d);
      db.prepare('UPDATE players SET ppbr = ?, games_played = games_played + 1 WHERE id = ?').run(after, p.id);
      db.prepare('INSERT INTO rating_history (player_id, game_id, type, ppbr_before, ppbr_after, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(p.id, gid, 'game', p.ppbr, after, `Game vs ${p.id === me.id || p.id === partner.id ? `${o1.name} & ${o2.name}` : `${me.name} & ${partner.name}`} (${sm}–${so})`, ts);
    }
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crew.id, me.id, 'game', `${me.name} & ${partner.name} vs ${o1.name} & ${o2.name} — ${sm}–${so}`, ts);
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
    db.prepare('INSERT INTO activity (crew_id, player_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(g.crew_id, p.id, 'veto', `${p.name} voided game #${g.id} ("Don't count this game") — ratings reversed for all four players`, ts);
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

/* ---------------- pages ---------------- */

app.get('/join/:code', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`PPBR listening on port ${PORT}`);
});
