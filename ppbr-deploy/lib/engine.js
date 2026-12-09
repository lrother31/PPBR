'use strict';
/**
 * PPI rating engine — purpose-built for pickup pickleball (Dec 8, 2026).
 *
 * The base mirrors the PUBLISHED method of widely recognized pickleball
 * rating systems (their exact formulas are proprietary and have never been
 * released): performance vs expectation on point share, weighted by margin,
 * recency and experience, on the same rating scale, seeded from the player's
 * self-reported rating.
 *
 * On top of that base, three purpose-built adjustments for pickup play,
 * where partners are random and levels are mixed:
 *   1. WIN-FIRST BLEND: ~58% of every move is the RESULT (win/loss, priced
 *      against the other team's strength via expected win probability);
 *      ~42% is the performance-vs-expectation margin math from the base.
 *      A hard floor rides on top: a win NEVER lowers a rating and a loss
 *      NEVER raises one. (Under the pure mirror-the-base math, winning a
 *      close game you were "supposed" to win big could cost you rating — in
 *      the pilot's first 19 games, 16 of 76 player-games ended backwards.)
 *   2. TAPER INSTEAD OF THE FREEZE: established ratings freeze a game
 *      entirely when team averages are 0.5+ apart and the favorite wins
 *      (their 0.5 rule). In pickup that gap is half the morning, so PPI
 *      never freezes: movement tapers as the gap grows (full weight within
 *      0.25, ~half at 0.5, a quarter beyond 0.75). An upset always counts
 *      in full — it's the most informative result in pickup.
 *   3. EXPERIENCE RAMP (kept from the base, and it matters MORE here):
 *      new players move faster (1.4x for their first 5 games, settling to
 *      0.8x after 30). In established ratings the ramp settles a new rating;
 *      in PPI it is also the correction window for a self-reported baseline
 *      that may be rounded, stale, or optimistic.
 *
 * Every game still moves a player only a small step (hard cap ±0.12), and
 * both partners on a team move by the same amount.
 *
 * Framing shown to users: "PPI closely mirrors widely recognized pickleball
 * rating formulas, but it's purpose-built for pickup pickleball." PPI is
 * unofficial; games logged here never affect any official rating.
 * (Dec 9, 2026: the app never names any specific rating organization —
 * Larry's call, to stay clear of trademark trouble.)
 */

const MAX_MOVE = 0.12; // hard cap on any single-game move, small steps by design
const K_RESULT = 0.07; // win/loss component (~58% of a typical move)
const K_MARGIN = 0.05; // performance-vs-expectation component (~42%)
const MIN_MOVE = 0.005; // the sign floor: a win pays at least this, a loss costs at least this

/** Expected point share for a team, from the two team ratings (logistic). */
function expectedShare(teamRating, oppRating) {
  return 1 / (1 + Math.pow(10, -(teamRating - oppRating) * 1.2));
}

/** Expected win probability for a team, from the two team ratings (logistic). */
function expectedWinProb(teamRating, oppRating) {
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
 * Movement taper for when the higher-rated team wins: full weight when the
 * teams are within 0.25, easing to a quarter beyond 0.75. Upsets (and games
 * between level teams) always count in full.
 */
function gapWeight(gap) {
  if (gap <= 0.25) return 1;
  if (gap <= 0.5) return 1 - (gap - 0.25) * 2;   // 1.0 -> 0.5
  if (gap <= 0.75) return 0.5 - (gap - 0.5) * 1; // 0.5 -> 0.25
  return 0.25;
}

/**
 * Compute per-player deltas for a doubles game.
 * players: { a1, a2, b1, b2 } each { id, ppbr, games_played }
 * Returns { playerId: delta }.
 */
function computeDeltas({ a1, a2, b1, b2 }, scoreA, scoreB) {
  const teamA = (a1.ppbr + a2.ppbr) / 2;
  const teamB = (b1.ppbr + b2.ppbr) / 2;
  const gap = Math.abs(teamA - teamB);
  const total = scoreA + scoreB;
  const shareA = scoreA / total;
  const shareB = scoreB / total;
  const expA = expectedShare(teamA, teamB);
  const expB = expectedShare(teamB, teamA);
  const winProbA = expectedWinProb(teamA, teamB);
  const aWon = scoreA > scoreB;
  const higherWon = (teamA > teamB && aWon) || (teamB > teamA && !aWon);
  const w = higherWon ? gapWeight(gap) : 1;

  const deltas = {};
  const side = (p, share, exp, winProb, won) => {
    let raw = experienceFactor(p.games_played) *
      (K_RESULT * ((won ? 1 : 0) - winProb) + K_MARGIN * (share - exp));
    raw *= w;
    if (won && raw < MIN_MOVE) raw = MIN_MOVE;   // a win never costs rating
    if (!won && raw > -MIN_MOVE) raw = -MIN_MOVE; // a loss never pays rating
    deltas[p.id] = clamp(raw);
  };
  side(a1, shareA, expA, winProbA, aWon);
  side(a2, shareA, expA, winProbA, aWon);
  side(b1, shareB, expB, 1 - winProbA, !aWon);
  side(b2, shareB, expB, 1 - winProbA, !aWon);
  return deltas;
}

function clamp(v) {
  return Math.max(-MAX_MOVE, Math.min(MAX_MOVE, v));
}

const round3 = (v) => Math.round(v * 1000) / 1000;

module.exports = { computeDeltas, expectedShare, expectedWinProb, experienceFactor, gapWeight, round3, MAX_MOVE };
