'use strict';
/**
 * PPBR database layer — SQLite via Node's built-in node:sqlite.
 * One file DB at data/ppbr.db (override with PPBR_DB env var).
 *
 * The app starts BLANK: exactly one crew ("Ocotillo Crew", join code
 * OCOTILLO-PPBR), zero players, zero games. No seed/sample players, ever.
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.PPBR_DB || path.join(__dirname, '..', 'data', 'ppbr.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS crews (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  join_code  TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  show_awards INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS players (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  official_dupr  REAL NOT NULL,           -- the self-reported rating the player reports (baseline source)
  dupr_id        TEXT,                    -- optional legacy rating ID (disambiguation only)
  phone          TEXT,                    -- optional
  ppbr           REAL NOT NULL,           -- current Pickup Pickleball Rating
  baseline_ppbr  REAL NOT NULL,           -- PPBR at card creation / last rebaseline
  photo          TEXT,                    -- data URL (JPEG), pilot scale
  games_played   INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crew_members (
  crew_id   INTEGER NOT NULL REFERENCES crews(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  joined_at TEXT NOT NULL,
  show_awards INTEGER NOT NULL DEFAULT 1,
  hidden_at TEXT,                         -- over sesh removed from THIS player's page only
  PRIMARY KEY (crew_id, player_id)
);

CREATE TABLE IF NOT EXISTS games (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  crew_id       INTEGER REFERENCES crews(id),  -- NULL = a crew-less "quick game"
  a1 INTEGER NOT NULL REFERENCES players(id),  -- submitter
  a2 INTEGER NOT NULL REFERENCES players(id),  -- submitter's partner
  b1 INTEGER NOT NULL REFERENCES players(id),  -- opponent 1
  b2 INTEGER NOT NULL REFERENCES players(id),  -- opponent 2
  score_a INTEGER NOT NULL,
  score_b INTEGER NOT NULL,
  submitted_by INTEGER NOT NULL REFERENCES players(id),
  status TEXT NOT NULL DEFAULT 'counted',      -- counted | voided
  voided_by INTEGER REFERENCES players(id),
  voided_at TEXT,
  created_at TEXT NOT NULL                     -- when the SCORE WAS ENTERED (veto clock starts here)
);

-- Per-player rating movement for one game, so a veto can reverse it exactly.
CREATE TABLE IF NOT EXISTS game_moves (
  game_id   INTEGER NOT NULL REFERENCES games(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  delta     REAL NOT NULL,
  PRIMARY KEY (game_id, player_id)
);

-- Every change to a player's PPBR. Powers the history graph, trends and audit.
CREATE TABLE IF NOT EXISTS rating_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id   INTEGER NOT NULL REFERENCES players(id),
  game_id     INTEGER REFERENCES games(id),
  type        TEXT NOT NULL,  -- baseline | game | veto_reversal | veto_restore | rebaseline
  ppbr_before REAL,           -- NULL for the initial baseline row
  ppbr_after  REAL NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL
);

-- Crew-visible activity log: joins, vetoes, rebaselines, check-ins.
CREATE TABLE IF NOT EXISTS activity (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  crew_id    INTEGER REFERENCES crews(id),
  player_id  INTEGER REFERENCES players(id),
  type       TEXT NOT NULL,   -- join | veto | unveto | rebaseline | checkin | game
  detail     TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkins (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  crew_id    INTEGER NOT NULL REFERENCES crews(id),
  player_id  INTEGER NOT NULL REFERENCES players(id),
  venue      TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Homepage announcement (Larry, Dec 9, 2026): the latest row is the one
-- showing; posting a new one replaces it and re-shows for everyone.
CREATE TABLE IF NOT EXISTS announcements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Feedback sent from the announcement banner's form; read by Larry only
-- (phone-gated admin endpoint).
CREATE TABLE IF NOT EXISTS feedback (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id  INTEGER REFERENCES players(id),
  name       TEXT,
  message    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Scheduled session sign-up (Larry, Dec 10, 2026): a future sesh with a
-- fixed number of spots, shared by a long random token link. The creator
-- is auto-confirmed; once the spots fill, later sign-ups waitlist in order
-- and are promoted automatically when a confirmed player drops out. On
-- game day the session converts (once) into a Quick Pickle Sesh crew —
-- started_crew_id — carrying the confirmed players. crew_id optionally
-- ties the session to a standing crew the creator belongs to. Both crew
-- links are nulled out when that crew is deleted, so a session never
-- blocks a crew deletion. Times are stored as UTC ISO strings; timezone
-- is the creator's IANA zone, kept for display.
CREATE TABLE IF NOT EXISTS sessions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  token           TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  location        TEXT NOT NULL,
  note            TEXT,
  starts_at       TEXT NOT NULL,
  ends_at         TEXT NOT NULL,
  timezone        TEXT NOT NULL,
  spots           INTEGER NOT NULL,
  courts_reserved INTEGER NOT NULL DEFAULT 0,
  suggested_min   REAL,
  suggested_max   REAL,
  crew_id         INTEGER REFERENCES crews(id),
  created_by      INTEGER NOT NULL REFERENCES players(id),
  cancelled_at    TEXT,
  started_crew_id INTEGER REFERENCES crews(id),
  created_at      TEXT NOT NULL
);

-- One row per player per session. The autoincrement id IS the sign-up
-- order: confirmed players list in id order, and the earliest waitlisted
-- id is the next one promoted when a spot opens.
CREATE TABLE IF NOT EXISTS session_signups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  player_id  INTEGER NOT NULL REFERENCES players(id),
  status     TEXT NOT NULL CHECK (status IN ('confirmed', 'waitlisted', 'declined')),
  created_at TEXT NOT NULL,
  hidden_at  TEXT,                        -- over sesh removed from THIS player's page only
  UNIQUE (session_id, player_id)
);
CREATE INDEX IF NOT EXISTS idx_session_signups_session ON session_signups (session_id, status, id);
CREATE INDEX IF NOT EXISTS idx_session_signups_player ON session_signups (player_id);
`);

// --- Migration: players.removed_at (self-removal tombstone) for DBs created earlier. ---
const playerCols = db.prepare('PRAGMA table_info(players)').all().map(c => c.name);
if (!playerCols.includes('removed_at')) {
  db.exec('ALTER TABLE players ADD COLUMN removed_at TEXT');
}

// --- Migration: crew creation support — who created the crew, whether it is
// a standing crew ('crew') or a one-off session ('sesh'), and when a sesh ended. ---
const crewCols = db.prepare('PRAGMA table_info(crews)').all().map(c => c.name);
if (!crewCols.includes('created_by')) {
  db.exec('ALTER TABLE crews ADD COLUMN created_by INTEGER REFERENCES players(id)');
}
if (!crewCols.includes('kind')) {
  db.exec("ALTER TABLE crews ADD COLUMN kind TEXT NOT NULL DEFAULT 'crew'");
}
if (!crewCols.includes('ended_at')) {
  db.exec('ALTER TABLE crews ADD COLUMN ended_at TEXT');
}

// --- Migration: awards visibility. The group-level choice is set when a
// regular crew or Quick Pickle Sesh is created (and can be changed later by
// its creator); the member-level choice lets each person hide the same
// awards on their own screen. Both default ON, so every existing crew,
// sesh, and membership is
// unchanged. These columns control display only — games and award data are
// always kept and computed. ---
if (!crewCols.includes('show_awards')) {
  db.exec('ALTER TABLE crews ADD COLUMN show_awards INTEGER NOT NULL DEFAULT 1');
}
const crewMemberCols = db.prepare('PRAGMA table_info(crew_members)').all().map(c => c.name);
if (!crewMemberCols.includes('show_awards')) {
  db.exec('ALTER TABLE crew_members ADD COLUMN show_awards INTEGER NOT NULL DEFAULT 1');
}

// --- Migration: games.crew_id must allow NULL for crew-less "quick games"
// (one-off games logged from the home page picker, tied to no crew or sesh).
// SQLite can't drop a NOT NULL constraint in place, so rebuild the table
// when an older DB still has the constraint. Fresh DBs are created with the
// nullable column above and skip this. ---
const gamesSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'games'").get();
if (gamesSqlRow && /crew_id\s+INTEGER\s+NOT\s+NULL/i.test(gamesSqlRow.sql || '')) {
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(`
  BEGIN IMMEDIATE;
  CREATE TABLE games_new (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    crew_id       INTEGER REFERENCES crews(id),
    a1 INTEGER NOT NULL REFERENCES players(id),
    a2 INTEGER NOT NULL REFERENCES players(id),
    b1 INTEGER NOT NULL REFERENCES players(id),
    b2 INTEGER NOT NULL REFERENCES players(id),
    score_a INTEGER NOT NULL,
    score_b INTEGER NOT NULL,
    submitted_by INTEGER NOT NULL REFERENCES players(id),
    status TEXT NOT NULL DEFAULT 'counted',
    voided_by INTEGER REFERENCES players(id),
    voided_at TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO games_new (id, crew_id, a1, a2, b1, b2, score_a, score_b, submitted_by, status, voided_by, voided_at, created_at)
    SELECT id, crew_id, a1, a2, b1, b2, score_a, score_b, submitted_by, status, voided_by, voided_at, created_at FROM games;
  DROP TABLE games;
  ALTER TABLE games_new RENAME TO games;
  COMMIT;
  `);
  db.exec('PRAGMA foreign_keys = ON;');
}

// --- Migration: session_signups gains a persisted 'declined' RSVP
// (Larry, Dec 10, 2026: Join / Decline at the top of the sesh invite).
// SQLite can't widen a CHECK in place, so rebuild when an older DB still
// has the two-status constraint. Row ids (the sign-up order) are kept. ---
const signupsSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_signups'").get();
if (signupsSqlRow && !/declined/i.test(signupsSqlRow.sql || '')) {
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(`
  BEGIN IMMEDIATE;
  CREATE TABLE session_signups_new (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    player_id  INTEGER NOT NULL REFERENCES players(id),
    status     TEXT NOT NULL CHECK (status IN ('confirmed', 'waitlisted', 'declined')),
    created_at TEXT NOT NULL,
    UNIQUE (session_id, player_id)
  );
  INSERT INTO session_signups_new (id, session_id, player_id, status, created_at)
    SELECT id, session_id, player_id, status, created_at FROM session_signups;
  DROP TABLE session_signups;
  ALTER TABLE session_signups_new RENAME TO session_signups;
  CREATE INDEX IF NOT EXISTS idx_session_signups_session ON session_signups (session_id, status, id);
  CREATE INDEX IF NOT EXISTS idx_session_signups_player ON session_signups (player_id);
  COMMIT;
  `);
  db.exec('PRAGMA foreign_keys = ON;');
}

// --- Migration: per-player "Remove from my page" for an over sesh
// (Larry, Dec 10, 2026). Display only, one player at a time: the sesh,
// its games, ratings and everybody else's page are untouched. A started
// or ad hoc sesh hides through its crew membership; a scheduled sesh
// that never started hides through its sign-up. ---
if (!db.prepare('PRAGMA table_info(crew_members)').all().some(c => c.name === 'hidden_at')) {
  db.exec('ALTER TABLE crew_members ADD COLUMN hidden_at TEXT');
}
if (!db.prepare('PRAGMA table_info(session_signups)').all().some(c => c.name === 'hidden_at')) {
  db.exec('ALTER TABLE session_signups ADD COLUMN hidden_at TEXT');
}

// --- Migration: sesh game formats (Larry, Dec 11, 2026). A scheduled
// sesh picks Open Play (today's behaviour, and the default for every
// existing row), Round Robin, Popcorn, or King of the Court, plus how
// many courts it has, a soft rounds target, and whether the finished
// sesh shows a 1st/2nd/3rd podium. Format games always count toward
// PPI — there is deliberately no column for turning that off — and
// matchups never use PPI, so there is no matchup-setting column either.
//
// The rounds themselves hang off the SESSION (the sesh crew it starts
// is found through sessions.started_crew_id): who actually showed up,
// each round, its assigned courts, and who sat out. A match's score is
// an ordinary games row once entered, so ratings, history, awards and
// the 24-hour veto all work exactly like a hand-logged game; game_id
// is NULL until then, and UNIQUE so one court can never be scored as
// two games. ---
const sessionCols = db.prepare('PRAGMA table_info(sessions)').all().map(c => c.name);
if (!sessionCols.includes('game_format')) {
  db.exec("ALTER TABLE sessions ADD COLUMN game_format TEXT NOT NULL DEFAULT 'open_play'");
}
if (!sessionCols.includes('court_count')) {
  db.exec('ALTER TABLE sessions ADD COLUMN court_count INTEGER NOT NULL DEFAULT 2');
}
if (!sessionCols.includes('show_podium')) {
  db.exec('ALTER TABLE sessions ADD COLUMN show_podium INTEGER NOT NULL DEFAULT 1');
}
if (!sessionCols.includes('rounds_target')) {
  db.exec('ALTER TABLE sessions ADD COLUMN rounds_target INTEGER NOT NULL DEFAULT 6');
}
// Quick format seshes (Larry, Dec 11, 2026): the rounds engine hangs
// off a sessions row, so a format Quick Pickle Sesh carries an internal
// one (is_quick = 1, started_crew_id set at creation, no sign-ups, its
// token never shown). Every scheduled surface — Upcoming, Crew-tab
// session rows, invite links, auto-start — excludes it, and its
// lifecycle is the ad hoc sesh's, never a scheduled clock. Open Play
// quick seshes get no row at all, exactly as before.
if (!sessionCols.includes('is_quick')) {
  db.exec('ALTER TABLE sessions ADD COLUMN is_quick INTEGER NOT NULL DEFAULT 0');
}

// --- Migration: unified sesh creation (Larry, Dec 11, 2026). Crews are
// curated friend groups and a sesh is organized games, so one Create a
// sesh flow asks whether the sesh is part of a crew, then Start now or
// Plan for later. crews.source_crew_id remembers that regular crew on
// the sesh itself (NULL for a crew, a crew-less sesh, and every sesh
// made before this) — the sesh roster is still only who actually joins,
// the link just labels the sesh and preloads the crew on who's-here.
// sessions.show_awards holds a planned sesh's awards choice until it
// starts and the choice moves onto the sesh crew; existing rows default
// ON, exactly how they behaved. Seshes a crew session already started
// are backfilled from sessions.crew_id, so they label themselves too. ---
if (!crewCols.includes('source_crew_id')) {
  db.exec('ALTER TABLE crews ADD COLUMN source_crew_id INTEGER REFERENCES crews(id)');
  db.exec(`
    UPDATE crews SET source_crew_id = (
      SELECT s.crew_id FROM sessions s
      WHERE s.started_crew_id = crews.id AND s.crew_id IS NOT NULL
      ORDER BY s.id ASC LIMIT 1)
    WHERE kind = 'sesh'`);
}
if (!sessionCols.includes('show_awards')) {
  db.exec('ALTER TABLE sessions ADD COLUMN show_awards INTEGER NOT NULL DEFAULT 1');
}

db.exec(`
-- Who is actually here for a format sesh. One row per person ever put
-- on the roster (confirmed players who showed, plus walk-ups and late
-- arrivals); active = 0 marks somebody the organizer took out between
-- rounds, whose played games and standings stay.
CREATE TABLE IF NOT EXISTS format_attendees (
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  player_id  INTEGER NOT NULL REFERENCES players(id),
  active     INTEGER NOT NULL DEFAULT 1,
  added_at   TEXT NOT NULL,
  PRIMARY KEY (session_id, player_id)
);

CREATE TABLE IF NOT EXISTS format_rounds (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  round_no   INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (session_id, round_no)
);

CREATE TABLE IF NOT EXISTS format_matches (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id INTEGER NOT NULL REFERENCES format_rounds(id),
  court_no INTEGER NOT NULL,
  a1 INTEGER NOT NULL REFERENCES players(id),
  a2 INTEGER NOT NULL REFERENCES players(id),
  b1 INTEGER NOT NULL REFERENCES players(id),
  b2 INTEGER NOT NULL REFERENCES players(id),
  game_id  INTEGER UNIQUE REFERENCES games(id),
  UNIQUE (round_id, court_no)
);

CREATE TABLE IF NOT EXISTS format_sitouts (
  round_id  INTEGER NOT NULL REFERENCES format_rounds(id),
  player_id INTEGER NOT NULL REFERENCES players(id),
  PRIMARY KEY (round_id, player_id)
);
CREATE INDEX IF NOT EXISTS idx_format_rounds_session ON format_rounds (session_id, round_no);
CREATE INDEX IF NOT EXISTS idx_format_matches_round ON format_matches (round_id, court_no);
`);

// --- Migration: Crews Reppin (Larry, Dec 11, 2026). A player card
// shows up to three REGULAR crews under the Joined date — never a
// sesh. The flag lives on the membership, so leaving a crew or the
// crew being deleted takes it off the card with no extra bookkeeping.
// One-time backfill when the column first appears: everyone's first
// three regular crews, in the order they joined them (fewer if they
// are in fewer). players.rep_choice_made flips the first time somebody
// touches the toggle themselves; until then a trigger keeps the
// default spirit for new cards and new joins — a regular crew joined
// while repping fewer than three is repped automatically. Once a
// choice is made nothing is ever auto-added or refilled, including
// deliberately repping nobody. Leaving never silently refills from
// crews already held either way. ---
if (!db.prepare('PRAGMA table_info(players)').all().some(c => c.name === 'rep_choice_made')) {
  db.exec('ALTER TABLE players ADD COLUMN rep_choice_made INTEGER NOT NULL DEFAULT 0');
}
if (!db.prepare('PRAGMA table_info(crew_members)').all().some(c => c.name === 'repped')) {
  db.exec('ALTER TABLE crew_members ADD COLUMN repped INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    UPDATE crew_members SET repped = 1
    WHERE (crew_id, player_id) IN (
      SELECT crew_id, player_id FROM (
        SELECT m.crew_id, m.player_id,
               ROW_NUMBER() OVER (PARTITION BY m.player_id
                                  ORDER BY m.joined_at ASC, m.crew_id ASC) AS rn
        FROM crew_members m JOIN crews c ON c.id = m.crew_id
        WHERE COALESCE(c.kind, 'crew') = 'crew')
      WHERE rn <= 3)`);
}
db.exec(`
CREATE TRIGGER IF NOT EXISTS rep_new_crew_member
AFTER INSERT ON crew_members
WHEN (SELECT COALESCE(kind, 'crew') FROM crews WHERE id = NEW.crew_id) = 'crew'
 AND (SELECT rep_choice_made FROM players WHERE id = NEW.player_id) = 0
 AND (SELECT COUNT(*) FROM crew_members m JOIN crews c ON c.id = m.crew_id
      WHERE m.player_id = NEW.player_id AND m.repped = 1
        AND COALESCE(c.kind, 'crew') = 'crew') < 3
BEGIN
  UPDATE crew_members SET repped = 1
  WHERE crew_id = NEW.crew_id AND player_id = NEW.player_id;
END;`);

// --- Migration: crew / sesh admin controls (Larry, Dec 11, 2026).
// The admin is separate from the creator, so a regular crew can be
// handed over without rewriting who started it. Existing crews and
// seshes backfill their creator. Co-admin lives on the membership:
// leaving or being removed drops the role with the membership, and a
// person who rejoins comes back as an ordinary member. Admins are
// janitors, not gatekeepers — nothing here gates joining or inviting.
//
// The seeded Ocotillo Crew has no creator. In production its admin is
// Larry: verified live Dec 11, 2026 as player 1, an active member of
// crew 1 / OCOTILLO-PPBR. The backfill below is deliberately narrow —
// that exact seeded crew, still creator-less and admin-less, and
// player 1 still an active member — so a fresh blank DB (no players)
// stays blank and no other crew is ever claimed by it. ---
if (!db.prepare('PRAGMA table_info(crews)').all().some(c => c.name === 'admin_player_id')) {
  db.exec('ALTER TABLE crews ADD COLUMN admin_player_id INTEGER REFERENCES players(id)');
  db.exec('UPDATE crews SET admin_player_id = created_by WHERE admin_player_id IS NULL');
}
if (!db.prepare('PRAGMA table_info(crew_members)').all().some(c => c.name === 'is_co_admin')) {
  db.exec('ALTER TABLE crew_members ADD COLUMN is_co_admin INTEGER NOT NULL DEFAULT 0');
}
db.exec(`
  UPDATE crews SET admin_player_id = 1
  WHERE id = 1 AND join_code = 'OCOTILLO-PPBR' AND COALESCE(kind, 'crew') = 'crew'
    AND created_by IS NULL AND admin_player_id IS NULL
    AND EXISTS (SELECT 1 FROM crew_members m JOIN players p ON p.id = m.player_id
                WHERE m.crew_id = crews.id AND m.player_id = 1 AND p.removed_at IS NULL)`);

// --- Seed: the one and only crew. Nothing else. ---
const nowIso = () => new Date().toISOString();
const seedCrew = db.prepare('SELECT id FROM crews WHERE join_code = ?').get('OCOTILLO-PPBR');
if (!seedCrew) {
  db.prepare('INSERT INTO crews (name, join_code, created_at) VALUES (?, ?, ?)')
    .run('Ocotillo Crew', 'OCOTILLO-PPBR', nowIso());
}

module.exports = { db, DB_PATH, nowIso };
