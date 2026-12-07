'use strict';
/**
 * PPBR rating engine — a DUPR-MIRROR APPROXIMATION.
 *
 * DUPR's exact formula is proprietary. PPBR mirrors its published method as
 * closely as possible: a modified Elo where each game moves a rating based on
 * PERFORMANCE vs EXPECTATION — the score you actually produced compared with
 * the score the four ratings predicted — weighted by:
 *   - MARGIN: a blowout moves ratings more than a squeaker (via point share).
 *   - EXPERIENCE: newer players (fewer logged games) move faster; established
 *     players move slower. (DUPR behaves the same way.)
 *   - RECENCY: a small extra weight on a player's most recent games is folded
 *     into the experience curve — early games in a player's history count for
 *     more of their movement, later games settle.
 *   - THE 0.5 RULE (DUPR algorithm update, announced Nov 24, 2026; rolled out
 *     Nov 4, applied to every match submitted since Nov 23, 2026): when the
 *     AVERAGE rating of each doubles team is 0.5 or greater apart and the
 *     higher-rated team wins, all four players stay unchanged, whatever the
 *     score. An upset still counts as before, and teams within 0.5 move on
 *     performance vs expectation as usual. PPBR mirrors this because its
 *     whole point is "if these games had counted, here's what your DUPR
 *     would have done" — under the old PPBR math a 4.0/4.0 team beating a
 *     3.3/3.3 team 11-9 would have LOST rating, the exact outcome DUPR
 *     removed.
 *
 * Framing shown to users: "If these games had counted, here's what your DUPR
 * would have done." It is an approximation, never identical to DUPR.
 */

const MAX_MOVE = 0.12; // hard cap on any single-game move, like DUPR's small steps

/** Expected point share for a team, from the two team ratings (logistic). */
function expectedShare(teamRating, oppRating) {
  return 1 / (1 + Math.pow(10, -(teamRating - oppRating) * 1.2));
}

/** Experience factor: fewer games -> faster movement. */
function experienceFactor(gamesPlayed) {
  if (gamesPlayed < 5) return 1.4;
  if (gamesPlayed < 15) return 1.15;
  if (gamesPlayed < 30) return 1.0;
  return 0.8;
}

/**
 * Compute per-player deltas for a doubles game.
 * players: { a1, a2, b1, b2 } each { id, ppbr, games_played }
 * Returns { playerId: delta }.
 */
function computeDeltas({ a1, a2, b1, b2 }, scoreA, scoreB) {
  const teamA = (a1.ppbr + a2.ppbr) / 2;
  const teamB = (b1.ppbr + b2.ppbr) / 2;
  // DUPR 0.5 rule (Nov 2026): team averages 0.5+ apart and the higher-rated
  // team wins -> nobody moves, whatever the score. Upsets still count.
  if (Math.abs(teamA - teamB) >= 0.5) {
    const higherWins = (teamA > teamB && scoreA > scoreB) || (teamB > teamA && scoreB > scoreA);
    if (higherWins) return { [a1.id]: 0, [a2.id]: 0, [b1.id]: 0, [b2.id]: 0 };
  }
  const total = scoreA + scoreB;
  const shareA = scoreA / total;
  const shareB = scoreB / total;
  const expA = expectedShare(teamA, teamB);
  const expB = expectedShare(teamB, teamA);
  const BASE_K = 0.28;

  const deltas = {};
  for (const p of [a1, a2]) {
    const raw = BASE_K * experienceFactor(p.games_played) * (shareA - expA);
    deltas[p.id] = clamp(raw);
  }
  for (const p of [b1, b2]) {
    const raw = BASE_K * experienceFactor(p.games_played) * (shareB - expB);
    deltas[p.id] = clamp(raw);
  }
  return deltas;
}

function clamp(v) {
  return Math.max(-MAX_MOVE, Math.min(MAX_MOVE, v));
}

const round3 = (v) => Math.round(v * 1000) / 1000;

module.exports = { computeDeltas, expectedShare, experienceFactor, round3, MAX_MOVE };
