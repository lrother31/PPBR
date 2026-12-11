'use strict';
/**
 * Automatic SQLite backups for PPI.
 *
 * A backup is made with VACUUM INTO (a consistent SQLite copy, including
 * committed WAL data), integrity-checked, and only then renamed into place.
 * Failures are logged and returned as null: backup trouble must never take
 * the pilot site down. The default directory is `backups/` beside PPBR_DB,
 * so Render keeps them on its persistent disk (/data/backups).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DAY_MS = 24 * 60 * 60 * 1000;
const BACKUP_RE = /^ppbr-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z\.db$/;

function backupName(date) {
  return `ppbr-${date.toISOString().replace(/[-:.]/g, '')}.db`;
}

function backupDate(name) {
  const m = BACKUP_RE.exec(name);
  if (!m) return null;
  const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** True only for a readable SQLite file passing integrity + FK checks. */
function verifyBackup(file) {
  let copy;
  try {
    copy = new DatabaseSync(file, { readOnly: true });
    const integrity = copy.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok') return false;
    return copy.prepare('PRAGMA foreign_key_check').all().length === 0;
  } catch {
    return false;
  } finally {
    try { copy?.close(); } catch {}
  }
}

function createBackupManager({
  db,
  dbPath,
  backupDir = process.env.PPBR_BACKUP_DIR || path.join(path.dirname(dbPath), 'backups'),
  retention = 14,
  // 14 copies is the goal, but photos live in the DB. Do not let backups
  // crowd the live DB off Render's 1 GB disk: oldest copies go first,
  // while the newest verified copy is always kept.
  maxTotalBytes = 512 * 1024 * 1024,
  intervalMs = DAY_MS,
  now = () => new Date(),
  logger = console,
} = {}) {
  let running = false;
  let verifiedName = null;

  function list() {
    let names;
    try { names = fs.readdirSync(backupDir); } catch { return []; }
    return names.flatMap((name) => {
      const createdAt = backupDate(name);
      if (!createdAt) return [];
      const file = path.join(backupDir, name);
      try {
        const stat = fs.statSync(file);
        return stat.isFile() ? [{ name, path: file, createdAt, size: stat.size }] : [];
      } catch { return []; }
    }).sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name));
  }

  const latest = () => list()[0] || null;

  function isVerified(backup) {
    if (!backup) return false;
    if (verifiedName === backup.name) return true;
    if (!verifyBackup(backup.path)) return false;
    verifiedName = backup.name;
    return true;
  }

  function prune() {
    const backups = list();
    let total = backups.reduce((sum, b) => sum + b.size, 0);
    backups.forEach((backup, index) => {
      if (index < retention) return;
      try { fs.unlinkSync(backup.path); total -= backup.size; } catch (e) {
        logger.error(`[backup] could not prune ${backup.name}: ${e.message}`);
      }
    });
    let kept = list();
    total = kept.reduce((sum, b) => sum + b.size, 0);
    while (total > maxTotalBytes && kept.length > 1) {
      const oldest = kept[kept.length - 1];
      try { fs.unlinkSync(oldest.path); } catch (e) {
        logger.error(`[backup] could not prune ${oldest.name}: ${e.message}`);
        break;
      }
      total -= oldest.size;
      kept = kept.slice(0, -1);
    }
    return list();
  }

  function cleanStaleTemps() {
    let names;
    try { names = fs.readdirSync(backupDir); } catch { return; }
    for (const name of names) {
      if (!name.startsWith('.ppbr-') || !name.endsWith('.tmp.db')) continue;
      const file = path.join(backupDir, name);
      try {
        if (now().getTime() - fs.statSync(file).mtimeMs > DAY_MS) fs.unlinkSync(file);
      } catch {}
    }
  }

  function createBackup() {
    if (running || dbPath === ':memory:') return null;
    running = true;
    const createdAt = now();
    const name = backupName(createdAt);
    const finalPath = path.join(backupDir, name);
    const tempPath = path.join(
      backupDir,
      `.ppbr-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp.db`,
    );
    try {
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(backupDir, 0o700); } catch {}
      cleanStaleTemps();
      if (fs.existsSync(finalPath)) throw new Error(`${name} already exists`);
      db.prepare('VACUUM INTO ?').run(tempPath);
      fs.chmodSync(tempPath, 0o600);
      if (!verifyBackup(tempPath)) throw new Error('new backup failed integrity check');
      fs.renameSync(tempPath, finalPath);
      verifiedName = name;
      const backup = { name, path: finalPath, createdAt, size: fs.statSync(finalPath).size };
      prune();
      logger.log(`[backup] created ${name} (${backup.size} bytes, integrity ok)`);
      return latest()?.name === name ? backup : latest();
    } catch (e) {
      try { fs.unlinkSync(tempPath); } catch {}
      logger.error(`[backup] FAILED: ${e.message}`);
      return null;
    } finally {
      running = false;
    }
  }

  function backupIfDue() {
    try {
      const current = latest();
      if (current && now().getTime() - current.createdAt.getTime() < intervalMs) {
        if (isVerified(current)) return current;
        logger.error(`[backup] latest backup ${current.name} failed integrity check; making a fresh one`);
      }
      // A failed fresh copy may fall back to an older one, never a corrupt one.
      return createBackup() || (isVerified(current) ? current : null);
    } catch (e) {
      logger.error(`[backup] FAILED: ${e.message}`);
      return null;
    }
  }

  function start(checkEveryMs = 60 * 60 * 1000) {
    backupIfDue();
    const timer = setInterval(backupIfDue, checkEveryMs);
    timer.unref();
    return timer;
  }

  function status() {
    const backups = list();
    const current = backups[0] || null;
    return {
      count: backups.length,
      totalBytes: backups.reduce((sum, b) => sum + b.size, 0),
      latest: current && {
        name: current.name,
        createdAt: current.createdAt.toISOString(),
        size: current.size,
        integrityOk: isVerified(current),
      },
    };
  }

  return { backupDir, list, latest, createBackup, backupIfDue, prune, start, status };
}

/**
 * Backup downloads contain phone numbers and photos, so they deliberately
 * do NOT use the pilot's phone-gated admin pattern (any cardholder knows
 * their own phone). A long random env token is required; unset/short means
 * the endpoints do not exist. Header only, never a query string.
 */
function backupTokenAuthorized(authorization, token = process.env.PPBR_BACKUP_TOKEN) {
  if (!token || token.length < 32) return null; // disabled
  const m = /^Bearer ([^\s]+)$/.exec(String(authorization || ''));
  if (!m) return false;
  const digest = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(digest(m[1]), digest(token));
}

module.exports = { createBackupManager, verifyBackup, backupTokenAuthorized, DAY_MS };
