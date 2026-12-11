'use strict';
/**
 * Sesh game formats — the rounds engine (Larry, Dec 11, 2026).
 *
 * Three formats share one shape: who's here -> build a round (courts,
 * teams, sit-outs) -> scores in -> build the next round.
 *   - Round Robin: a randomized rotation that works hard for a new
 *     partner every round, spreads opponents out, and rotates sit-outs
 *     fairly.
 *   - Popcorn: shuffle and deal again every round. The only guardrail
 *     is avoiding the identical foursome back-to-back where possible.
 *   - King of the Court: Round 1 is random; after that, movement comes
 *     only from that day's results — winners move up a court, losers
 *     move down, top-court winners and bottom-court losers stay, and
 *     partners split.
 *
 * Matchups NEVER use PPI (Larry, Dec 11, 2026): this module is handed
 * player ids and the rounds already assigned, nothing else. It has no
 * ratings to look at even if it wanted them. Games still move PPI after
 * a score goes in — that is the rating engine's job, in server.js.
 *
 * Everything here is pure and synchronous: buildRound() takes plain
 * data and returns plain data, so it can be tested without a database.
 * The random source is injectable for the same reason.
 */

const FORMAT_LABELS = {
  open_play: 'Open Play',
  round_robin: 'Round Robin',
  popcorn: 'Popcorn',
  king_of_court: 'King of the Court',
};

const GAME_FORMATS = Object.keys(FORMAT_LABELS);

/* ---------------- small helpers ---------------- */

function shuffled(ids, rand) {
  const a = [...ids];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const pairKey = (x, y) => (x < y ? x + ':' + y : y + ':' + x);
const setKey = (ids) => [...ids].sort((a, b) => a - b).join(':');

/* What has already happened in this sesh, from the rounds as ASSIGNED.
   A vetoed game still counts here: those four people really were put on
   a court together, and the format never rewinds. */
function historyOf(previousRounds) {
  const games = new Map();     // playerId -> assigned matches
  const sitOuts = new Map();   // playerId -> rounds sat out
  const partners = new Map();  // pairKey -> times partnered
  const opponents = new Map(); // pairKey -> times opposed
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const round of previousRounds) {
    for (const m of round.matches) {
      for (const id of [...m.teamA, ...m.teamB]) bump(games, id);
      bump(partners, pairKey(m.teamA[0], m.teamA[1]));
      bump(partners, pairKey(m.teamB[0], m.teamB[1]));
      for (const x of m.teamA) for (const y of m.teamB) bump(opponents, pairKey(x, y));
    }
    for (const id of round.sitOuts || []) bump(sitOuts, id);
  }
  const last = previousRounds[previousRounds.length - 1];
  return { games, sitOuts, partners, opponents, lastSitOuts: new Set(last ? last.sitOuts || [] : []) };
}

/* Who plays and who sits. Fewest assigned games plays first, then most
   sit-outs, so nobody sits twice before everybody has sat once where
   that is avoidable, and a late arrival (zero games) goes straight in.
   `extra` may add a format's own tie-break before the random one — King
   of the Court uses it so the bottom court rotates out first. */
function pickPlaying(playerIds, courts, hist, rand, extra) {
  const seats = courts * 4;
  const noise = new Map(playerIds.map(id => [id, rand()]));
  const ordered = [...playerIds].sort((x, y) =>
    (hist.games.get(x) || 0) - (hist.games.get(y) || 0) ||
    (hist.sitOuts.get(y) || 0) - (hist.sitOuts.get(x) || 0) ||
    // At a cycle boundary everybody is level again; last round's
    // sit-outs still do not sit straight back down.
    hist.lastSitOuts.has(y) - hist.lastSitOuts.has(x) ||
    (extra ? extra(x) - extra(y) : 0) ||
    noise.get(x) - noise.get(y));
  return { playing: ordered.slice(0, seats), sitOuts: ordered.slice(seats) };
}

/* The three ways to split four people into two teams. */
function pairingsOf(four) {
  const [a, b, c, d] = four;
  return [
    { teamA: [a, b], teamB: [c, d] },
    { teamA: [a, c], teamB: [b, d] },
    { teamA: [a, d], teamB: [b, c] },
  ];
}

/* ---------------- Round Robin ----------------
   Partners first, courts second, because "new partner every round" is
   the promise and opponent spread is the nice-to-have. Each attempt
   starts from a random draw and hill-climbs with two-pair swaps; many
   attempts run and the best is kept, which finds a repeat-free partner
   round whenever one is there to be found at pilot sizes, and spreads
   the repeats evenly when the math says somebody must repeat. */

function repeatPenalty(count) {
  // One repeat is bad; a second repeat of the SAME pair is much worse
  // than two different pairs repeating once, so repeats spread out.
  return count ? 100 * count * count : 0;
}

function partnerPenalty(pairs, hist) {
  return pairs.reduce((s, p) => s + repeatPenalty(hist.partners.get(pairKey(p[0], p[1])) || 0), 0);
}

function courtOpponentPenalty(teamA, teamB, hist) {
  let s = 0;
  for (const x of teamA) for (const y of teamB) {
    const c = hist.opponents.get(pairKey(x, y)) || 0;
    s += c * c;
  }
  return s;
}

/* Hill-climb a list of pairs: try every way to re-split two pairs, keep
   any improvement, until nothing improves. `penaltyOf(pair)` prices one
   pair on its own, so the same climber serves partner pairs (two people)
   and courts (two teams, priced by opponent repeats). */
function improvePairs(pairs, penaltyOf, resplit) {
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 40) {
    improved = false;
    for (let i = 0; i < pairs.length && !improved; i++) {
      for (let j = i + 1; j < pairs.length && !improved; j++) {
        const now = penaltyOf(pairs[i]) + penaltyOf(pairs[j]);
        if (!now) continue;
        for (const [p, q] of resplit(pairs[i], pairs[j])) {
          if (penaltyOf(p) + penaltyOf(q) < now) {
            pairs[i] = p; pairs[j] = q; improved = true; break;
          }
        }
      }
    }
  }
  return pairs;
}

function roundRobinCourts(playing, hist, rand) {
  let best = null;
  // Plenty of restarts at sesh sizes; each one is cheap, and the whole
  // search still finishes well inside a tap.
  const attempts = playing.length <= 20 ? 80 : 30;
  for (let t = 0; t < attempts; t++) {
    const dealt = shuffled(playing, rand);
    let pairs = [];
    for (let i = 0; i < dealt.length; i += 2) pairs.push([dealt[i], dealt[i + 1]]);
    pairs = improvePairs(pairs,
      (p) => repeatPenalty(hist.partners.get(pairKey(p[0], p[1])) || 0),
      (p, q) => [
        [[p[0], q[0]], [p[1], q[1]]],
        [[p[0], q[1]], [p[1], q[0]]],
      ]);
    const pPenalty = partnerPenalty(pairs, hist);
    if (best && pPenalty > best.pPenalty) continue;

    const teams = shuffled(pairs, rand);
    let courts = [];
    for (let i = 0; i < teams.length; i += 2) courts.push([teams[i], teams[i + 1]]);
    courts = improvePairs(courts,
      (c) => courtOpponentPenalty(c[0], c[1], hist),
      (c, d) => [
        [[c[0], d[0]], [c[1], d[1]]],
        [[c[0], d[1]], [c[1], d[0]]],
      ]);
    const oPenalty = courts.reduce((s, c) => s + courtOpponentPenalty(c[0], c[1], hist), 0);
    if (!best || pPenalty < best.pPenalty || oPenalty < best.oPenalty) {
      best = { courts, pPenalty, oPenalty };
      if (!pPenalty && !oPenalty) break; // cannot be beaten
    }
  }
  return shuffled(best.courts, rand).map(([teamA, teamB]) => ({ teamA, teamB }));
}

/* ---------------- Popcorn ----------------
   A fresh random draw. Repeats can happen — that is popcorn — but the
   identical foursome does not land twice in a row when another draw
   avoids it (with four players there is no other draw, and that is
   fine). */

function popcornCourts(playing, previousRounds, rand) {
  const prev = previousRounds[previousRounds.length - 1];
  const prevSets = new Set((prev ? prev.matches : []).map(m => setKey([...m.teamA, ...m.teamB])));
  let best = null;
  for (let t = 0; t < 200; t++) {
    const dealt = shuffled(playing, rand);
    const courts = [];
    for (let i = 0; i < dealt.length; i += 4) {
      courts.push({ teamA: [dealt[i], dealt[i + 1]], teamB: [dealt[i + 2], dealt[i + 3]] });
    }
    const repeats = courts.filter(c => prevSets.has(setKey([...c.teamA, ...c.teamB]))).length;
    if (!repeats) return courts;
    if (!best || repeats < best.repeats) best = { courts, repeats };
  }
  return best.courts;
}

/* ---------------- King of the Court ----------------
   Round 1 is random. After that a player's destination court comes
   only from the round just played: winners up one, losers down one,
   top-court winners and bottom-court losers stay. Somebody who sat
   out, arrived late, or was not in the last round comes in at the
   bottom. A vetoed game still moves people by its stored score — the
   round was played in good faith and the format never rewinds.

   With a stable roster that fills the courts, every destination holds
   exactly four people and the movement is exact. Sit-outs, leavers,
   late arrivals, or a changed court count make it best-effort: people
   line up by destination (last round's players first, then its
   sit-outs, then newcomers) and courts fill from the top, so spill
   lands as close to where it was headed as the numbers allow. */

function kingDestinations(playerIds, courts, previousRounds) {
  const dest = new Map(); // playerId -> { court, tier }  tier: 0 played, 1 sat, 2 new
  const prev = previousRounds[previousRounds.length - 1];
  if (prev) {
    const prevCourts = prev.matches.length;
    for (const m of prev.matches) {
      if (m.scoreA === null || m.scoreA === undefined ||
          m.scoreB === null || m.scoreB === undefined) continue;
      const winners = m.scoreA > m.scoreB ? m.teamA : m.teamB;
      const losers = m.scoreA > m.scoreB ? m.teamB : m.teamA;
      const up = Math.max(1, m.courtNo - 1);
      const down = Math.min(prevCourts, m.courtNo + 1);
      for (const id of winners) dest.set(id, { court: Math.min(up, courts), tier: 0 });
      for (const id of losers) dest.set(id, { court: Math.min(down, courts), tier: 0 });
    }
    for (const id of prev.sitOuts || []) {
      if (!dest.has(id)) dest.set(id, { court: courts, tier: 1 });
    }
  }
  for (const id of playerIds) {
    if (!dest.has(id)) dest.set(id, { court: courts, tier: 2 });
  }
  return dest;
}

/* Teams on one King court: partners split. Last round's partnership is
   avoided whenever a split allows it; older repeats break the next
   tie; the rest is random. */
function kingTeams(four, hist, previousRounds, rand) {
  const prev = previousRounds[previousRounds.length - 1];
  const prevPartners = new Set();
  for (const m of prev ? prev.matches : []) {
    prevPartners.add(pairKey(m.teamA[0], m.teamA[1]));
    prevPartners.add(pairKey(m.teamB[0], m.teamB[1]));
  }
  const price = ({ teamA, teamB }) => {
    let s = 0;
    for (const t of [teamA, teamB]) {
      if (prevPartners.has(pairKey(t[0], t[1]))) s += 1000;
      s += repeatPenalty(hist.partners.get(pairKey(t[0], t[1])) || 0);
    }
    return s;
  };
  const options = shuffled(pairingsOf(four), rand);
  return options.reduce((best, o) => (price(o) < price(best) ? o : best), options[0]);
}

function kingRound(playerIds, courts, hist, previousRounds, rand) {
  if (!previousRounds.length) {
    // Round 1: random courts, random teams, random sit-outs.
    const { playing, sitOuts } = pickPlaying(playerIds, courts, hist, rand);
    const dealt = shuffled(playing, rand);
    const matches = [];
    for (let i = 0; i < dealt.length; i += 4) {
      matches.push({ teamA: [dealt[i], dealt[i + 1]], teamB: [dealt[i + 2], dealt[i + 3]] });
    }
    return { matches, sitOuts };
  }
  const dest = kingDestinations(playerIds, courts, previousRounds);
  // Sit-outs stay fair (fewest games first); among equals the bottom
  // court rotates out before the top court does.
  const { playing, sitOuts } = pickPlaying(playerIds, courts, hist, rand,
    (id) => dest.get(id).court * 10 + dest.get(id).tier);
  const noise = new Map(playing.map(id => [id, rand()]));
  const lined = [...playing].sort((x, y) =>
    dest.get(x).court - dest.get(y).court ||
    dest.get(x).tier - dest.get(y).tier ||
    noise.get(x) - noise.get(y));
  const matches = [];
  for (let i = 0; i < lined.length; i += 4) {
    matches.push(kingTeams(lined.slice(i, i + 4), hist, previousRounds, rand));
  }
  return { matches, sitOuts };
}

/* ---------------- the one entry point ----------------
   format: 'round_robin' | 'popcorn' | 'king_of_court'
   playerIds: who is here and active this round
   courtCount: courts the sesh has (fewer may be used if people run out)
   previousRounds: [{ matches: [{ courtNo, teamA, teamB, scoreA, scoreB }],
                      sitOuts: [playerId] }] in round order
   Returns { matches: [{ courtNo, teamA, teamB }], sitOuts: [playerId] }.
   Callers validate the head count; this still refuses a round it
   cannot honestly build. */
function buildRound({ format, playerIds, courtCount, previousRounds = [], random = Math.random }) {
  const ids = [...new Set(playerIds)];
  const courts = Math.min(courtCount, Math.floor(ids.length / 4));
  if (courts < 1) throw new Error('A format round needs at least 4 players.');
  const hist = historyOf(previousRounds);
  let built;
  if (format === 'king_of_court') {
    built = kingRound(ids, courts, hist, previousRounds, random);
  } else if (format === 'round_robin' || format === 'popcorn') {
    const { playing, sitOuts } = pickPlaying(ids, courts, hist, random);
    built = {
      matches: format === 'round_robin'
        ? roundRobinCourts(playing, hist, random)
        : popcornCourts(playing, previousRounds, random),
      sitOuts,
    };
  } else {
    throw new Error(`Unknown game format: ${format}`);
  }
  return {
    matches: built.matches.map((m, i) => ({ courtNo: i + 1, teamA: m.teamA, teamB: m.teamB })),
    sitOuts: built.sitOuts,
  };
}

module.exports = { FORMAT_LABELS, GAME_FORMATS, buildRound };
