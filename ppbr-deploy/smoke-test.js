'use strict';
/* Smoke test for PPBR standalone. Spawns the server on a scratch DB/port,
 * walks the pilot flow over HTTP, and asserts every step. */
const { spawn } = require('child_process');
const fs = require('fs');
const { computeDeltas } = require('./lib/engine');

const PORT = 3219;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = '/tmp/ppbr-smoke.db';
for (const suffix of ['', '-wal', '-shm', '-journal']) { try { fs.unlinkSync(DB + suffix); } catch {} }

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function req(method, path, body) {
  const res = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const server = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT), PPBR_DB: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    // wait for listen
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(BASE + '/api/bootstrap'); up = r.ok; } catch { await sleep(200); }
    }
    check('server starts and answers', up);

    // 1. Blank start: one crew, zero players
    const boot = await req('GET', '/api/bootstrap');
    check('blank start: exactly one crew', boot.json.crews.length === 1);
    check('blank start: crew is Ocotillo Crew / OCOTILLO-PPBR',
      boot.json.crews[0].name === 'Ocotillo Crew' && boot.json.crews[0].joinCode === 'OCOTILLO-PPBR');
    check('blank start: zero players', boot.json.playerCount === 0);
    check('blank start: zero crew members', boot.json.crews[0].memberCount === 0);

    // 2. Join URL serves the join page
    const joinPage = await fetch(BASE + '/join/OCOTILLO-PPBR');
    const joinHtml = await joinPage.text();
    check('GET /join/OCOTILLO-PPBR serves the app page', joinPage.status === 200 && joinHtml.includes('Welcome back'));
    const homePage = await fetch(BASE + '/');
    const homeHtml = await homePage.text();
    check('GET / serves the app page', homePage.status === 200);
    check('page links the install manifest and has the home-screen button',
      homeHtml.includes('/manifest.json') && homeHtml.includes('btn-install') && homeHtml.includes('apple-touch-icon'));
    check('share preview + badge branding wired (Larry, Dec 9, 2026): og/twitter tags, badge favicon, header + onboarding badge',
      homeHtml.includes('property="og:image"') && homeHtml.includes('https://ppbr.onrender.com/og-image.png') &&
      homeHtml.includes('name="twitter:card"') && homeHtml.includes('rel="icon" type="image/png" href="/icon-192.png"') &&
      homeHtml.includes('class="brand-badge"') && homeHtml.includes('class="onboard-badge"'));
    const ogRes = await fetch(BASE + '/og-image.png');
    check('og-image.png serves as a PNG', ogRes.status === 200 && (ogRes.headers.get('content-type') || '').includes('image/png'));
    const appJsRes = await req('GET', '/app.js');
    check('app.js carries the same-first-name tile disambiguation',
      appJsRes.status === 200 && appJsRes.text.includes('function tileLabels'));
    check('award cards are shareable (tap a card, share the image)',
      homeHtml.includes('data-award-card="pimp"') && homeHtml.includes('data-award-card="pickled"') &&
      appJsRes.text.includes('async function shareAward') && appJsRes.text.includes('drawAwardImage'));
    check('roster title shows the crew member count',
      appJsRes.text.includes('roster (${crewDetail.roster.length})'));
    const manifestRes = await fetch(BASE + '/manifest.json');
    const manifest = await manifestRes.json().catch(() => null);
    check('manifest.json serves and names PPI', manifestRes.status === 200 && !!manifest && manifest.short_name === 'PPI');
    check('install icon is the green-square PPI mark, not the badge (Larry, Dec 9, 2026): manifest + apple-touch-icon point at icon-ppi files',
      !!manifest && JSON.stringify(manifest.icons || []).includes('/icon-ppi-192.png') && JSON.stringify(manifest.icons || []).includes('/icon-ppi-512.png') &&
      homeHtml.includes('rel="apple-touch-icon" href="/icon-ppi-512.png"'));
    const ppiIconRes = await fetch(BASE + '/icon-ppi-512.png');
    check('green-square install icon serves as PNG', ppiIconRes.status === 200 && (ppiIconRes.headers.get('content-type') || '').includes('image/png'));
    const swRes = await fetch(BASE + '/sw.js');
    check('service worker serves', swRes.status === 200);
    const iconRes = await fetch(BASE + '/icon-192.png');
    check('install icon serves as PNG', iconRes.status === 200 && (iconRes.headers.get('content-type') || '').includes('image/png'));
    const cssRes = await fetch(BASE + '/styles.css');
    const cssText = await cssRes.text();
    check('stylesheet disables double-tap zoom on tap targets (score steppers stay flat)',
      cssText.includes('touch-action: manipulation'));
    const appJsRes2 = await fetch(BASE + '/app.js');
    const appJsText = await appJsRes2.text();
    check('join landing moves the create card above Welcome back',
      appJsText.includes('insertBefore(createCard, welcomeCard)'));
    check('onboarding leads with Welcome back, create card below it',
      homeHtml.indexOf('Welcome back') > -1 &&
      homeHtml.indexOf('Welcome back') < homeHtml.indexOf("Haven't created a player card yet?"));

    // 3. Create a player (baseline = official DUPR)
    const p1 = await req('POST', '/api/players', { name: 'Larry Rother', officialDupr: 4.03, duprId: 'PW29DG', phone: '480-824-8218' });
    check('create player returns 201', p1.status === 201);
    check('baseline PPBR equals official DUPR', p1.json.player.ppbr === 4.03);
    const larry = p1.json.player;

    // 3b. Phone is required now (it's the card-reclaim key)
    const noPhone = await req('POST', '/api/players', { name: 'No Phone', officialDupr: 3.5 });
    check('create without phone rejected', noPhone.status === 400);

    // 3c. Reclaim: by phone, by DUPR ID, both together, and unknown -> 404
    const rc1 = await req('POST', '/api/players/reclaim', { phone: '(480) 824-8218' });
    check('reclaim by phone finds Larry', rc1.status === 200 && rc1.json.player.id === larry.id);
    const rc2 = await req('POST', '/api/players/reclaim', { duprId: 'pw29dg' });
    check('reclaim by DUPR ID (any case) finds Larry', rc2.status === 200 && rc2.json.player.id === larry.id);
    const rc3 = await req('POST', '/api/players/reclaim', { duprId: 'PW29DG', phone: '480-824-8218' });
    check('reclaim with both keys finds Larry', rc3.status === 200 && rc3.json.player.id === larry.id);
    const rc4 = await req('POST', '/api/players/reclaim', { duprId: 'PW29DG', phone: '480-555-0000' });
    check('reclaim with mismatched phone rejected', rc4.status === 404);
    const rc5 = await req('POST', '/api/players/reclaim', { phone: '480-555-9999' });
    check('reclaim unknown phone -> 404', rc5.status === 404);

    // 3d. Duplicate phone on create: blocked with the existing card offered,
    // and no second player is made (format differences don't slip past).
    const bootBefore = await req('GET', '/api/bootstrap');
    const dupCreate = await req('POST', '/api/players', { name: 'Larry Clone', officialDupr: 3.5, phone: '1 (480) 824-8218' });
    check('duplicate phone create -> 409', dupCreate.status === 409 && dupCreate.json.code === 'DUPLICATE_PHONE');
    check('duplicate response names the existing card',
      !!dupCreate.json.existingPlayer && dupCreate.json.existingPlayer.id === larry.id);
    const bootAfter = await req('GET', '/api/bootstrap');
    check('no duplicate player was created', bootAfter.json.playerCount === bootBefore.json.playerCount);

    // 4. Join crew with a LOWERCASE code — instant, no approval
    const join = await req('POST', '/api/crews/join', { playerId: larry.id, code: 'ocotillo-ppbr' });
    check('join with lowercase code succeeds', join.status === 201 && join.json.alreadyMember === false);
    const badJoin = await req('POST', '/api/crews/join', { playerId: larry.id, code: 'NOPE-123' });
    check('bad join code rejected', badJoin.status === 404);

    // 5. Three more players sign THEMSELVES up and join with the crew code.
    // (Dec 9, 2026: quick-add was removed at Larry's direction — nobody can
    // add another person; the only way in is your own card + joining yourself.)
    const crewId = join.json.crew.id;
    const adds = [];
    for (const [name, dupr, phone] of [['Test Player One', 3.42, '480-555-0101'], ['Test Player Two', 3.87, '480-555-0102'], ['Test Player Three', 4.21, '480-555-0103']]) {
      const c = await req('POST', '/api/players', { name, officialDupr: dupr, phone });
      check(`self sign-up ${name}`, c.status === 201);
      const j = await req('POST', '/api/crews/join', { playerId: c.json.player.id, code: 'OCOTILLO-PPBR' });
      check(`${name} joins the crew himself with the code`, j.status === 201);
      adds.push(c.json.player);
    }
    const crewAfter = await req('GET', `/api/crews/${crewId}`);
    check('roster has exactly 4 players', crewDetailCount(crewAfter) === 4);
    function crewDetailCount(r) { return r.json.roster.length; }

    const reclaimQuick = await req('POST', '/api/players/reclaim', { phone: '4805550102' });
    check('a self-created card can be reclaimed from Welcome back by phone',
      reclaimQuick.status === 200 && reclaimQuick.json.player.id === adds[1].id);
    const qaGone = await req('POST', `/api/crews/${crewId}/quickadd`, { name: 'No Phone Nora', officialDupr: 3.5, phone: '480-555-0199' });
    check('quick-add endpoint is gone (nobody can add another person)', qaGone.status === 404);
    const solo = await req('POST', '/api/players', { name: 'Solo Cardholder', officialDupr: 3.9, phone: '480-555-0150' });
    check('solo card created outside the crew', solo.status === 201);
    const soloJoin = await req('POST', '/api/crews/join', { playerId: solo.json.player.id, code: 'OCOTILLO-PPBR' });
    check('the solo cardholder joins the crew himself with the code', soloJoin.status === 201);
    const crewAfterMatch = await req('GET', `/api/crews/${crewId}`);
    check('the self-joined card is on the roster (roster 5)', crewDetailCount(crewAfterMatch) === 5);

    // 6. Tie score rejected before submit
    const tie = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: adds[1].id, opp1Id: adds[0].id, opp2Id: adds[2].id,
      scoreMine: 9, scoreOpp: 9,
    });
    check('tied score rejected with 400', tie.status === 400);

    // 7. Log an 11–7 game: Larry + Test Two vs Test One + Test Three
    const before = {};
    for (const p of [larry, ...adds]) before[p.id] = (await req('GET', `/api/players/${p.id}`)).json.player.ppbr;
    const game = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: adds[1].id, opp1Id: adds[0].id, opp2Id: adds[2].id,
      scoreMine: 11, scoreOpp: 7,
    });
    check('game submission returns 201 and counts immediately', game.status === 201 && game.json.game.status === 'counted');
    const gameId = game.json.game.id;
    let allMoved = true; const afterGame = {};
    for (const p of [larry, ...adds]) {
      afterGame[p.id] = (await req('GET', `/api/players/${p.id}`)).json.player.ppbr;
      if (afterGame[p.id] === before[p.id]) allMoved = false;
    }
    check('all four ratings moved after the game', allMoved,
      `Larry ${before[larry.id]}->${afterGame[larry.id]}, T1 ${before[adds[0].id]}->${afterGame[adds[0].id]}, T2 ${before[adds[1].id]}->${afterGame[adds[1].id]}, T3 ${before[adds[2].id]}->${afterGame[adds[2].id]}`);
    check('winners went up, losers went down',
      afterGame[larry.id] > before[larry.id] && afterGame[adds[0].id] < before[adds[0].id]);

    // lifetime stats after one counted game (Larry won 11–7)
    const stW = (await req('GET', `/api/players/${larry.id}`)).json.player.stats;
    check('stats: winner is 1–0, 100%, +4 diff, 11–7 points',
      !!stW && stW.wins === 1 && stW.losses === 0 && stW.winPct === 1 && stW.pointDiff === 4 && stW.pointsFor === 11 && stW.pointsAgainst === 7);
    const stL = (await req('GET', `/api/players/${adds[0].id}`)).json.player.stats;
    check('stats: loser is 0–1, 0%, −4 diff, 7–11 points',
      !!stL && stL.wins === 0 && stL.losses === 1 && stL.winPct === 0 && stL.pointDiff === -4 && stL.pointsFor === 7 && stL.pointsAgainst === 11);
    check('stats: streaks after one game (W1 / L1)',
      !!stW.streak && stW.streak.type === 'W' && stW.streak.count === 1 &&
      !!stL.streak && stL.streak.type === 'L' && stL.streak.count === 1);
    const larryTeamAvg = (before[larry.id] + before[adds[1].id]) / 2;
    const oppTeamAvg = (before[adds[0].id] + before[adds[2].id]) / 2;
    check('stats: avg diff per game + underdog wins (winner averaged the 11–7 margin; dog win only if his team was rated lower going in)',
      stW.avgPointDiff === 4 && stL.avgPointDiff === -4 &&
      stW.underdogWins === (larryTeamAvg < oppTeamAvg ? 1 : 0) && stL.underdogWins === 0);
    check('stats: no pickles yet, best partner is the game partner with 1 win',
      stW.picklesDealt === 0 && stW.picklesEaten === 0 &&
      !!stW.bestPartner && stW.bestPartner.name === adds[1].name && stW.bestPartner.wins === 1 && stW.bestPartner.games === 1);
    const otherGames = await req('GET', `/api/players/${adds[0].id}/games`);
    check('player view: another player\'s card data and games load from their perspective',
      !!stL && otherGames.json.games.length === 1 && otherGames.json.games[0].myDelta < 0);

    // history rows exist
    const hist = await req('GET', `/api/players/${larry.id}/history`);
    const gameRows = hist.json.history.filter(r => r.type === 'game' && r.gameId === gameId);
    check('rating history has a game row for the logged game', gameRows.length === 1);
    check('history starts with the baseline row', hist.json.history[0].type === 'baseline');

    // games list shows veto available within window
    const gamesList = await req('GET', `/api/players/${larry.id}/games`);
    const gv = gamesList.json.games.find(g => g.id === gameId);
    check('game listed with canVeto=true inside 24h window', !!gv && gv.canVeto === true);

    // 7b. ⚡ The Surge: today's biggest climb belongs to a winner of the game
    const surge1 = await req('GET', `/api/crews/${crewId}`);
    check('surge: a mover of the day exists after a game',
      Array.isArray(surge1.json.dailyMovers) && surge1.json.dailyMovers.length >= 1);
    const topMover = surge1.json.dailyMovers[0];
    check('surge: top mover is one of the winners with a positive net',
      !!topMover && topMover.net > 0 && [larry.id, adds[1].id].includes(topMover.playerId));
    check('surge: top mover date is today (Phoenix)', !!topMover && topMover.date === surge1.json.surgeToday);
    const histEntry = (surge1.json.awardHistory || []).find(d => d.date === surge1.json.surgeToday);
    check('awards: history has today with the same P.I.M.P. winner',
      !!histEntry && !!histEntry.pimp && histEntry.pimp.playerId === topMover.playerId);

    // 8. Veto by one of the four players (an opponent) reverses everything
    const veto = await req('POST', `/api/games/${gameId}/veto`, { playerId: adds[0].id });
    check('veto by an opponent succeeds', veto.status === 200 && veto.json.game.status === 'voided');
    let allReversed = true;
    for (const p of [larry, ...adds]) {
      const now = (await req('GET', `/api/players/${p.id}`)).json.player;
      if (Math.abs(now.ppbr - before[p.id]) > 0.0005 || now.gamesPlayed !== 0) allReversed = false;
    }
    check('veto reversed all four ratings to baseline and gamesPlayed to 0', allReversed);
    const stV = (await req('GET', `/api/players/${larry.id}`)).json.player.stats;
    check('stats: voided game drops out of lifetime stats',
      !!stV && stV.games === 0 && stV.wins === 0 && stV.pointsFor === 0 && stV.pointDiff === 0);
    const hist2 = await req('GET', `/api/players/${larry.id}/history`);
    check('veto reversal is in the rating history', hist2.json.history.some(r => r.type === 'veto_reversal' && r.gameId === gameId));
    const crewAct = await req('GET', `/api/crews/${crewId}`);
    check('veto is logged in crew activity', crewAct.json.activity.some(a => a.type === 'veto'));
    const veto2 = await req('POST', `/api/games/${gameId}/veto`, { playerId: larry.id });
    check('second veto rejected (already voided)', veto2.status === 400);

    // 8a2. ↩ Undo the veto: only the player who cast it, within 24h of the
    // veto; restores all four ratings and gamesPlayed exactly.
    const gvV = (await req('GET', `/api/players/${adds[0].id}/games`)).json.games.find(g => g.id === gameId);
    check('voided game offers canUnveto to the vetoer', !!gvV && gvV.canUnveto === true);
    const gvL = (await req('GET', `/api/players/${larry.id}/games`)).json.games.find(g => g.id === gameId);
    check('voided game does NOT offer canUnveto to another player', !!gvL && gvL.canUnveto === false);
    const unBad = await req('POST', `/api/games/${gameId}/unveto`, { playerId: larry.id });
    check('unveto by a non-vetoer rejected', unBad.status === 403);
    const un = await req('POST', `/api/games/${gameId}/unveto`, { playerId: adds[0].id });
    check('unveto by the vetoer succeeds', un.status === 200 && un.json.game.status === 'counted');
    let allRestored = true;
    for (const p of [larry, ...adds]) {
      const now = (await req('GET', `/api/players/${p.id}`)).json.player;
      if (Math.abs(now.ppbr - afterGame[p.id]) > 0.0005 || now.gamesPlayed !== 1) allRestored = false;
    }
    check('unveto restored all four ratings and gamesPlayed', allRestored);
    const histU = await req('GET', `/api/players/${larry.id}/history`);
    check('veto restore is in the rating history', histU.json.history.some(r => r.type === 'veto_restore' && r.gameId === gameId));
    const un2 = await req('POST', `/api/games/${gameId}/unveto`, { playerId: adds[0].id });
    check('second unveto rejected (game not voided)', un2.status === 400);
    const reVeto = await req('POST', `/api/games/${gameId}/veto`, { playerId: adds[0].id });
    check('re-veto after unveto works (voided state restored for later checks)',
      reVeto.status === 200 && reVeto.json.game.status === 'voided');

    // 8b. After the veto, the day's Surge is wiped out (net back to zero)
    const surge2 = await req('GET', `/api/crews/${crewId}`);
    check('surge: vetoed day has no mover', (surge2.json.dailyMovers || []).length === 0);

    // 8c. 🥒 Got Pickled and Put Away: an 11–0 shutout makes the board; a veto clears it
    const pickleGame = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: adds[1].id, opp1Id: adds[0].id, opp2Id: adds[2].id,
      scoreMine: 11, scoreOpp: 0,
    });
    check('pickle game logged', pickleGame.status === 201);
    const stPk = (await req('GET', `/api/players/${larry.id}`)).json.player.stats;
    const stPkL = (await req('GET', `/api/players/${adds[0].id}`)).json.player.stats;
    check('stats: shutout counts as a pickle dealt for the winner, eaten for the loser',
      stPk.picklesDealt === 1 && stPkL.picklesEaten === 1);
    const pk1 = await req('GET', `/api/crews/${crewId}`);
    const todayPickles = (pk1.json.dailyPickles || []).find(d => d.date === pk1.json.surgeToday);
    check('pickle: shutout appears on the board', !!todayPickles && todayPickles.games.length === 1 && todayPickles.games[0].score === '11–0');
    check('pickle: winners/losers carry ids and names for photos',
      !!todayPickles && todayPickles.games[0].winners.some(w => w.id === larry.id && w.name === 'Larry Rother')
      && todayPickles.games[0].losers.some(w => w.name === 'Test Player One'));
    const pickleVeto = await req('POST', `/api/games/${pickleGame.json.game.id}/veto`, { playerId: adds[0].id });
    check('pickle game vetoed', pickleVeto.status === 200);
    const pk2 = await req('GET', `/api/crews/${crewId}`);
    check('pickle: vetoed shutout leaves the board', (pk2.json.dailyPickles || []).length === 0);

    // 8d. 🥒 The Gherkin Who Got Got: most losses wins; PPBR drop breaks ties; vetoes unwind it
    const gA = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: adds[1].id, opp1Id: adds[0].id, opp2Id: adds[2].id,
      scoreMine: 11, scoreOpp: 3,
    });
    const gB = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: adds[1].id, opp1Id: adds[0].id, opp2Id: adds[2].id,
      scoreMine: 11, scoreOpp: 6,
    });
    check('gherkin games logged', gA.status === 201 && gB.status === 201);
    const gh1 = await req('GET', `/api/crews/${crewId}`);
    const todayGherkin = (gh1.json.dailyGherkins || []).find(d => d.date === gh1.json.surgeToday);
    check('gherkin: a hard-luck winner exists with 2 losses',
      !!todayGherkin && todayGherkin.losses === 2 && [adds[0].id, adds[2].id].includes(todayGherkin.playerId));
    await req('POST', `/api/games/${gB.json.game.id}/veto`, { playerId: adds[0].id });
    await req('POST', `/api/games/${gA.json.game.id}/veto`, { playerId: adds[0].id });
    const gh2 = await req('GET', `/api/crews/${crewId}`);
    check('gherkin: vetoing the losses clears the board', (gh2.json.dailyGherkins || []).length === 0);
    const histAfterVeto = (gh2.json.awardHistory || []).find(d => d.date === gh2.json.surgeToday);
    check('awards: vetoed day drops out of history when no awards remain',
      !histAfterVeto || (!histAfterVeto.pimp && !histAfterVeto.limp && !(histAfterVeto.pickles || []).length));

    // 8e. 🏆 Biggest Winner (most wins, climb breaks ties) + 🎬 Almost Famous
    // (most losses by ≤2, biggest drop breaks ties)
    const cA = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: adds[1].id, opp1Id: adds[0].id, opp2Id: adds[2].id,
      scoreMine: 11, scoreOpp: 10,
    });
    const cB = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: adds[1].id, opp1Id: adds[0].id, opp2Id: adds[2].id,
      scoreMine: 11, scoreOpp: 9,
    });
    check('winner/almost games logged', cA.status === 201 && cB.status === 201);
    const wa = await req('GET', `/api/crews/${crewId}`);
    const todayWinner = (wa.json.dailyWinners || []).find(d => d.date === wa.json.surgeToday);
    check('winner: a Biggest Winner exists with 2 wins',
      !!todayWinner && todayWinner.wins === 2 && [larry.id, adds[1].id].includes(todayWinner.playerId));
    const todayAlmost = (wa.json.dailyAlmost || []).find(d => d.date === wa.json.surgeToday);
    check('almost: an Almost Famous exists with 2 close losses',
      !!todayAlmost && todayAlmost.closeLosses === 2 && [adds[0].id, adds[2].id].includes(todayAlmost.playerId));
    const histToday = (wa.json.awardHistory || []).find(d => d.date === wa.json.surgeToday);
    check('awards: history carries winner and almost for today',
      !!histToday && !!histToday.winner && !!histToday.almost);

    // 9. Rebaseline works and is logged
    const rb = await req('POST', `/api/players/${larry.id}/rebaseline`, { officialDupr: 4.10 });
    check('rebaseline sets PPBR to the new official DUPR', rb.status === 200 && rb.json.player.ppbr === 4.1);

    // 10. QR endpoint returns a PNG
    const qr = await fetch(BASE + '/api/qr?text=' + encodeURIComponent(BASE + '/join/OCOTILLO-PPBR'));
    check('QR endpoint returns image/png', qr.status === 200 && (qr.headers.get('content-type') || '').includes('image/png'));

    // 11. Check-in works
    const ci = await req('POST', '/api/checkins', { playerId: larry.id, crewId, venue: 'Life Time – Ocotillo' });
    check('manual check-in succeeds', ci.status === 201);

    // 11b. Privacy: phone numbers are never exposed in API responses
    const rosterNow = await req('GET', `/api/crews/${crewId}`);
    check('roster entries carry no phone field', rosterNow.json.roster.every(r => !('phone' in r)));
    check('player fetch carries no phone field', !('phone' in (await req('GET', `/api/players/${larry.id}`)).json.player));

    // 11c. Self-removal: log a fresh game, then remove Test Player Three and
    // verify the game STAYS for the other three and their ratings do NOT move.
    const game2 = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: adds[0].id, opp1Id: adds[1].id, opp2Id: adds[2].id,
      scoreMine: 11, scoreOpp: 5,
    });
    check('second game logged for removal test', game2.status === 201);
    const postGame = {};
    for (const p of [larry, adds[0], adds[1]]) postGame[p.id] = (await req('GET', `/api/players/${p.id}`)).json.player;
    const rm = await req('DELETE', `/api/players/${adds[2].id}`);
    check('self-removal succeeds', rm.status === 200 && rm.json.removed === true);
    const gone = await req('GET', `/api/players/${adds[2].id}`);
    check('removed player card is gone (404)', gone.status === 404);
    let untouched = true;
    for (const p of [larry, adds[0], adds[1]]) {
      const nowP = (await req('GET', `/api/players/${p.id}`)).json.player;
      if (nowP.ppbr !== postGame[p.id].ppbr || nowP.gamesPlayed !== postGame[p.id].gamesPlayed) untouched = false;
    }
    check('removal leaves the other three players\' ratings untouched', untouched);
    const myGames2 = await req('GET', `/api/players/${larry.id}/games`);
    const g2 = (myGames2.json.games || []).find(g => g.id === game2.json.game.id);
    check('game still visible to the other players after removal', !!g2);
    check('removed player shows as "Former player" in that game', !!g2 && JSON.stringify(g2).includes('Former player'));
    const rosterAfterRm = await req('GET', `/api/crews/${crewId}`);
    check('removed player is off the roster', !rosterAfterRm.json.roster.some(r => r.id === adds[2].id));
    const boot2 = await req('GET', '/api/bootstrap');
    check('active player count drops to 4 after removal', boot2.json.playerCount === 4);

    // 11d. Merge: the removed player's games can be restored onto a fresh
    // card. Test Player Three (baseline 4.21, phone 480-555-0103) signs up
    // again with a DIFFERENT self-reported DUPR, plays one game, then the
    // merge (authorized by the new card's phone) moves the old games over,
    // restores the original baseline, and rebuilds one continuous chain.
    const oldGames = (await req('GET', `/api/players/${adds[2].id}/games`)).json.games || [];
    check('merge setup: removed card games are still readable', oldGames.length >= 2);
    const fresh = await req('POST', '/api/players', { name: 'Test Player Three', officialDupr: 3.9, phone: '480-555-0103' });
    check('merge setup: removed player signs up fresh', fresh.status === 201);
    const freshP = fresh.json.player;
    await req('POST', '/api/crews/join', { playerId: freshP.id, code: 'OCOTILLO-PPBR' });
    const freshGame = await req('POST', '/api/games', {
      crewId, submittedBy: larry.id, partnerId: freshP.id, opp1Id: adds[0].id, opp2Id: adds[1].id,
      scoreMine: 11, scoreOpp: 3,
    });
    check('merge setup: fresh card plays a game', freshGame.status === 201);
    const larryBeforeMerge = (await req('GET', `/api/players/${larry.id}`)).json.player;
    const mergeBadPhone = await req('POST', '/api/admin/merge-players', { playerId: freshP.id, phone: '000-000-0000', fromPlayerId: adds[2].id });
    check('merge: wrong phone is rejected', mergeBadPhone.status === 403);
    const mergeNotRemoved = await req('POST', '/api/admin/merge-players', { playerId: freshP.id, phone: '480-555-0103', fromPlayerId: larry.id });
    check('merge: source card must be a removed card', mergeNotRemoved.status === 400);
    const soloBeforeMerge = (await req('GET', `/api/players/${solo.json.player.id}`)).json.player;
    const merge = await req('POST', '/api/admin/merge-players', { playerId: freshP.id, phone: '480-555-0103', fromPlayerId: adds[2].id });
    const mergedP = (await req('GET', `/api/players/${freshP.id}`)).json.player;
    const mergedGames = (await req('GET', `/api/players/${freshP.id}/games`)).json.games || [];
    const mergedHist = ((await req('GET', `/api/players/${freshP.id}/history`)).json.history || []).filter(h => h.type === 'game');
    const countedMerged = mergedGames.filter(g => g.status === 'counted').length;
    check('merge: old games land on the new card',
      merge.status === 200 && merge.json.merged === true && merge.json.gamesMoved === oldGames.length &&
      mergedGames.length === oldGames.length + 1 && mergedP.gamesPlayed === countedMerged,
      JSON.stringify(merge.json).slice(0, 200));
    check('merge: history rebuilt from the ORIGINAL baseline (4.21, not the new card\u2019s 3.9)',
      mergedHist.length === oldGames.length + 1 && Math.abs(mergedHist[0].ppbrBefore - 4.21) < 0.001,
      JSON.stringify(mergedHist.slice(0, 2)).slice(0, 200));
    const larryAfterMerge = (await req('GET', `/api/players/${larry.id}`)).json.player;
    const soloAfterMerge = (await req('GET', `/api/players/${solo.json.player.id}`)).json.player;
    check('merge: players who never shared a game with the merged card do not move at all; ' +
      'players in the fresh card\u2019s one game are only repriced slightly',
      soloAfterMerge.ppbr === soloBeforeMerge.ppbr && Math.abs(larryAfterMerge.ppbr - larryBeforeMerge.ppbr) < 0.1,
      `larry ${larryBeforeMerge.ppbr} -> ${larryAfterMerge.ppbr}, solo ${soloBeforeMerge.ppbr} -> ${soloAfterMerge.ppbr}`);
    const mergeAgain = await req('POST', '/api/admin/merge-players', { playerId: freshP.id, phone: '480-555-0103', fromPlayerId: adds[2].id });
    check('merge: a second merge finds nothing left to restore', mergeAgain.status === 400);

    // 11e. Admin set-phone: fix the phone (reclaim key) on a card, gated by
    // the caller's own phone; the number must not already be on another card.
    const spBad = await req('POST', '/api/admin/set-phone', { playerId: larry.id, phone: '000-000-0000', targetPlayerId: solo.json.player.id, newPhone: '480-555-0177' });
    check('set-phone: wrong caller phone is rejected', spBad.status === 403);
    const spClash = await req('POST', '/api/admin/set-phone', { playerId: larry.id, phone: '480-824-8218', targetPlayerId: solo.json.player.id, newPhone: '480-555-0103' });
    check('set-phone: a number already on another card is refused', spClash.status === 409);
    const spOk = await req('POST', '/api/admin/set-phone', { playerId: larry.id, phone: '480-824-8218', targetPlayerId: solo.json.player.id, newPhone: '480-555-0177' });
    check('set-phone: admin can set a card\u2019s phone', spOk.status === 200 && spOk.json.ok === true, JSON.stringify(spOk.json).slice(0, 160));
    const spReclaim = await req('POST', '/api/players/reclaim', { phone: '(480) 555-0177' });
    check('set-phone: the card reclaims by its new number', spReclaim.status === 200 && spReclaim.json.player.id === solo.json.player.id);

    // 12. Pickup formula (Dec 8, 2026): win-first blend on a DUPR-mirror base.
    // A win never lowers a rating, a loss never raises one; mismatched games
    // taper instead of freezing (no more DUPR 0.5 rule); upsets count in full.
    const mk = (id, ppbr) => ({ id, ppbr, games_played: 20 });
    const favClose = computeDeltas(
      { a1: mk('a1', 4.0), a2: mk('a2', 4.0), b1: mk('b1', 3.7), b2: mk('b2', 3.7) }, 11, 9);
    check('pickup formula: favorite winning 11-9 GAINS rating (old math took it away)',
      favClose.a1 > 0 && favClose.a2 > 0, JSON.stringify(favClose));
    check('pickup formula: losing that game COSTS rating (never pays)',
      favClose.b1 < 0 && favClose.b2 < 0, JSON.stringify(favClose));
    const favFar = computeDeltas(
      { a1: mk('a1', 4.0), a2: mk('a2', 4.0), b1: mk('b1', 3.3), b2: mk('b2', 3.3) }, 11, 9);
    check('pickup formula: 0.7-gap favorite win still counts (no freeze) but tapers below the 0.3-gap win',
      favFar.a1 > 0 && favFar.a1 < favClose.a1, JSON.stringify(favFar));
    const upset = computeDeltas(
      { a1: mk('a1', 4.0), a2: mk('a2', 4.0), b1: mk('b1', 3.3), b2: mk('b2', 3.3) }, 9, 11);
    check('pickup formula: upset counts in full — underdogs gain more than the tapered favorite win',
      upset.b1 > favFar.a1 && upset.a1 < 0, JSON.stringify(upset));
    const evenBlowout = computeDeltas(
      { a1: mk('a1', 3.8), a2: mk('a2', 3.8), b1: mk('b1', 3.8), b2: mk('b2', 3.8) }, 11, 0);
    const evenClose = computeDeltas(
      { a1: mk('a1', 3.8), a2: mk('a2', 3.8), b1: mk('b1', 3.8), b2: mk('b2', 3.8) }, 11, 9);
    check('pickup formula: at even ratings a blowout still pays more than a squeaker',
      evenBlowout.a1 > evenClose.a1 && evenClose.a1 > 0, JSON.stringify(evenBlowout));

    // 12b. Recompute endpoint: gated by the caller's own phone; running it
    // under the current engine must reproduce every roster PPI exactly
    // (the chain includes games, a veto, an un-veto and a removal by now).
    const badRecompute = await req('POST', '/api/admin/recompute', { playerId: larry.id, phone: '480-555-0000' });
    check('recompute rejects a wrong phone number', badRecompute.status === 403);
    const rosterBefore = (await req('GET', `/api/crews/${crewId}`)).json.roster;
    const recompute = await req('POST', '/api/admin/recompute', { playerId: larry.id, phone: '480-824-8218' });
    check('recompute runs for the card owner', recompute.status === 200 && recompute.json.ok === true,
      JSON.stringify(recompute.json).slice(0, 200));
    const rosterAfter = (await req('GET', `/api/crews/${crewId}`)).json.roster;
    let recomputeStable = rosterBefore.length === rosterAfter.length;
    for (const before of rosterBefore) {
      const after = rosterAfter.find(r => r.id === before.id);
      if (!after || Math.abs(after.ppbr - before.ppbr) > 0.002 || after.gamesPlayed !== before.gamesPlayed) recomputeStable = false;
    }
    check('recompute under the same engine reproduces every PPI and game count', recomputeStable);
    const homeHtml2 = await (await fetch(BASE + '/')).text();
    check('home page carries the how-PPI-is-calculated explainer',
      homeHtml2.includes('How is PPI calculated?') && homeHtml2.includes('purpose-built for pickup'));
    // Dec 9, 2026 de-branding (Larry): the app never names any specific
    // rating organization — no 'DUPR' string anywhere in the served client.
    check('de-branding: home page never names a rating organization',
      !homeHtml2.includes('DUPR'));
    const appJsTextDb = await (await fetch(BASE + '/app.js')).text();
    check('de-branding: app.js never names a rating organization',
      !appJsTextDb.includes('DUPR'));
    check('why-PPI page exists and is linked from home',
      homeHtml2.includes('id="view-why"') && homeHtml2.includes('Why PPI exists')
      && homeHtml2.includes('id="btn-why"') && homeHtml2.includes('for the rest of us'));
    check('why-PPI page: shortened "games behind it" section (Larry, Dec 10, 2026)',
      homeHtml2.includes('A rating is only as real as the games behind it')
      && homeHtml2.includes('million-plus rated players')
      && homeHtml2.includes('averaging about 10 games per rated player')
      && homeHtml2.includes('which might be the most honest rating')
      && !homeHtml2.includes("PPI isn't the official number"));

    // 13. Crew creator (Dec 7, 2026): anyone with a card can create a regular
    // crew or a Quick Pickle Sesh; one PPBR follows the player across crews;
    // ending a sesh (creator only) locks its breakdown and blocks logging.
    const q4c = await req('POST', '/api/players', { name: 'Test Player Four', officialDupr: 3.5, phone: '480-555-0104' });
    const q4j = await req('POST', '/api/crews/join', { playerId: q4c.json.player.id, code: 'OCOTILLO-PPBR' });
    check('crews: fourth active player signed up and joined for crew tests', q4j.status === 201 && !!q4c.json.player);
    const fourth = q4c.json.player;
    const cc1 = await req('POST', '/api/crews', { playerId: larry.id, name: 'Tuesday Night Crew', kind: 'crew' });
    check('crews: Larry creates a regular crew with its own join code',
      cc1.status === 201 && !!cc1.json.crew && !!cc1.json.crew.joinCode && cc1.json.crew.joinCode !== 'OCOTILLO-PPBR',
      JSON.stringify(cc1.json).slice(0, 200));
    const tCrew = cc1.json.crew;
    check('crews: creator is a member and kind is crew',
      !!tCrew && tCrew.kind === 'crew' && (cc1.json.crews || []).some(c => c.id === tCrew.id));
    const ccBad = await req('POST', '/api/crews', { playerId: larry.id, name: 'x', kind: 'crew' });
    check('crews: a one-letter crew name is rejected', ccBad.status === 400);
    for (const p of [adds[0], adds[1], fourth]) {
      const j = await req('POST', '/api/crews/join', { playerId: p.id, code: tCrew.joinCode });
      check(`crews: ${p.name} joins the new crew by its code`, j.status === 201 || j.status === 200);
    }
    const beforeCross = (await req('GET', `/api/players/${larry.id}`)).json.player.ppbr;
    const xg = await req('POST', '/api/games', {
      crewId: tCrew.id, submittedBy: larry.id, partnerId: adds[0].id, opp1Id: adds[1].id, opp2Id: fourth.id,
      scoreMine: 11, scoreOpp: 4,
    });
    check('crews: game logged in the new crew', xg.status === 201, JSON.stringify(xg.json).slice(0, 200));
    const afterCross = (await req('GET', `/api/players/${larry.id}`)).json.player.ppbr;
    const oldCrewView = await req('GET', `/api/crews/${crewId}`);
    const larryInOld = (oldCrewView.json.roster || []).find(p => p.id === larry.id);
    check('crews: one PPBR — moved by the new-crew game and seen moved in the old crew',
      afterCross !== beforeCross && !!larryInOld && Math.abs(larryInOld.ppbr - afterCross) < 0.0005,
      `before=${beforeCross} after=${afterCross} oldCrewSees=${larryInOld && larryInOld.ppbr}`);
    const homeMoversBefore = (await req('GET', `/api/crews/${crewId}`)).json.dailyMovers.length;
    const ccFresh = await req('POST', '/api/crews', { playerId: larry.id, name: 'Fresh Starters', kind: 'crew' });
    const freshView = await req('GET', `/api/crews/${ccFresh.json.crew.id}`);
    check('crews: a brand-new crew starts with empty awards (no bleed from other crews)',
      ccFresh.status === 201 && freshView.json.dailyMovers.length === 0 &&
      (freshView.json.awardHistory || []).every(d => !d.pimp && !d.limp && !d.winner && !d.almost && !(d.pickles || []).length) &&
      freshView.json.dailyGherkins.length === 0 && freshView.json.dailyWinners.length === 0 && freshView.json.dailyAlmost.length === 0,
      JSON.stringify(freshView.json.dailyMovers).slice(0, 200));
    const homeMoversAfter = (await req('GET', `/api/crews/${crewId}`)).json.dailyMovers.length;
    check('crews: home crew Surge unchanged by the new-crew check', homeMoversAfter === homeMoversBefore,
      `before=${homeMoversBefore} after=${homeMoversAfter}`);
    // Delete a crew: creator only, and never once it has games in it.
    const delGuard = await req('DELETE', `/api/crews/${tCrew.id}`, { playerId: larry.id });
    check('crews: a crew with games logged cannot be deleted', delGuard.status === 400);
    const ccDel = await req('POST', '/api/crews', { playerId: larry.id, name: 'Delete Me Crew', kind: 'crew' });
    const delCrewId = ccDel.json.crew.id;
    const delForbidden = await req('DELETE', `/api/crews/${delCrewId}`, { playerId: adds[0].id });
    check('crews: a non-creator cannot delete a crew', delForbidden.status === 403);
    const delOk = await req('DELETE', `/api/crews/${delCrewId}`, { playerId: larry.id });
    const delGone = await req('GET', `/api/crews/${delCrewId}`);
    const larryCrewsAfterDel = (await req('GET', `/api/players/${larry.id}`)).json.crews || [];
    check('crews: creator deletes an empty crew and it is gone',
      delOk.status === 200 && delOk.json.deleted === true && delGone.status === 404 &&
      !larryCrewsAfterDel.some(c => c.id === delCrewId));
    // Leave a crew: membership ends, games and PPI untouched.
    const ccLeave = await req('POST', '/api/crews', { playerId: larry.id, name: 'Leave Test Crew', kind: 'crew' });
    const leaveCrewId = ccLeave.json.crew.id;
    await req('POST', '/api/crews/join', { playerId: adds[0].id, code: ccLeave.json.crew.joinCode });
    const leaveNotMember = await req('POST', `/api/crews/${leaveCrewId}/leave`, { playerId: fourth.id });
    check('crews: a non-member cannot leave a crew', leaveNotMember.status === 400);
    const ppiBeforeLeave = (await req('GET', `/api/players/${adds[0].id}`)).json.player.ppbr;
    const leaveOk = await req('POST', `/api/crews/${leaveCrewId}/leave`, { playerId: adds[0].id });
    const leaverCrews = (await req('GET', `/api/players/${adds[0].id}`)).json.crews || [];
    const leaveView = await req('GET', `/api/crews/${leaveCrewId}`);
    const ppiAfterLeave = (await req('GET', `/api/players/${adds[0].id}`)).json.player.ppbr;
    check('crews: leaving drops the crew from your list and roster, PPI unchanged',
      leaveOk.status === 200 && leaveOk.json.left === true &&
      !leaverCrews.some(c => c.id === leaveCrewId) &&
      !(leaveView.json.roster || []).some(p => p.id === adds[0].id) &&
      (leaveView.json.roster || []).some(p => p.id === larry.id) &&
      Math.abs(ppiAfterLeave - ppiBeforeLeave) < 0.0005);

    // Member picker: search ANY cardholder by name, tap to add. (Kept
    // Dec 9, 2026: adding an EXISTING cardholder to a crew is fine — what
    // Larry removed is creating a brand-new card for someone else. The
    // search went global the same evening: it used to only see players
    // who already shared a crew with the searcher, so someone who signed
    // up via the general /join link — card, no crew yet — was invisible
    // here even though the directory could see them.)
    const freshId = ccFresh.json.crew.id;
    const firstLetter = adds[0].name.trim()[0];
    const search = await req('GET', `/api/players/search?by=${larry.id}&q=${encodeURIComponent(firstLetter)}`);
    check('member search: first letter already returns matches from your crews',
      search.status === 200 && (search.json.results || []).some(p => p.id === adds[0].id),
      JSON.stringify(search.json).slice(0, 200));
    const searchNone = await req('GET', `/api/players/search?by=${larry.id}&q=Zzzzz`);
    check('member search: no match returns an empty list',
      searchNone.status === 200 && (searchNone.json.results || []).length === 0, JSON.stringify(searchNone.json).slice(0, 120));
    // Regression (Larry, Dec 9, 2026): a cardholder in NO crew at all —
    // the general /join sign-up path — must be findable in the crew
    // Quick Add search and addable to a crew.
    const crewless = await req('POST', '/api/players', { name: 'Zelda Crewless', phone: '4805550199', officialDupr: 3.25 });
    const crewlessSearch = await req('GET', `/api/players/search?by=${larry.id}&q=Zelda`);
    const crewlessHit = (crewlessSearch.json.results || []).find(p => p.id === crewless.json.player.id);
    check('member search: a cardholder with no crew is findable (general sign-up regression)',
      crewless.status === 201 && crewlessSearch.status === 200 && !!crewlessHit &&
      Array.isArray(crewlessHit.crews) && crewlessHit.crews.length === 0,
      JSON.stringify(crewlessSearch.json).slice(0, 240));
    const crewlessAdd = await req('POST', `/api/crews/${freshId}/add-member`, { playerId: larry.id, memberId: crewless.json.player.id });
    const freshRoster2 = (await req('GET', `/api/crews/${freshId}`)).json.roster;
    check('add-member: the crewless cardholder joins the crew',
      crewlessAdd.status === 201 && freshRoster2.some(p => p.id === crewless.json.player.id),
      JSON.stringify(crewlessAdd.json).slice(0, 200));
    const addMem = await req('POST', `/api/crews/${freshId}/add-member`, { playerId: larry.id, memberId: adds[0].id });
    const freshRoster = (await req('GET', `/api/crews/${freshId}`)).json.roster;
    check('add-member: an existing player joins the new crew with no phone step',
      addMem.status === 201 && freshRoster.some(p => p.id === adds[0].id), JSON.stringify(addMem.json).slice(0, 200));
    const addAgain = await req('POST', `/api/crews/${freshId}/add-member`, { playerId: larry.id, memberId: adds[0].id });
    check('add-member: adding twice is a friendly no-op',
      addAgain.status === 200 && addAgain.json.alreadyMember === true, JSON.stringify(addAgain.json).slice(0, 160));
    const addStranger = await req('POST', `/api/crews/${freshId}/add-member`, { playerId: fourth.id, memberId: adds[1].id });
    check('add-member: a non-member of the crew cannot add people to it',
      addStranger.status === 403, JSON.stringify(addStranger.json).slice(0, 160));
    const cc2 = await req('POST', '/api/crews', { playerId: adds[0].id, name: '', kind: 'sesh' });
    check('sesh: blank name auto-names a Quick Pickle Sesh',
      cc2.status === 201 && /Quick Pickle Sesh/.test(cc2.json.crew.name), JSON.stringify(cc2.json).slice(0, 200));
    const sesh = cc2.json.crew;
    for (const p of [larry, adds[1], fourth]) {
      await req('POST', '/api/crews/join', { playerId: p.id, code: sesh.joinCode });
    }
    const sg = await req('POST', '/api/games', {
      crewId: sesh.id, submittedBy: adds[0].id, partnerId: larry.id, opp1Id: adds[1].id, opp2Id: fourth.id,
      scoreMine: 11, scoreOpp: 0,
    });
    check('sesh: shutout game logged in the sesh', sg.status === 201);
    const seshDetail = await req('GET', `/api/crews/${sesh.id}`);
    check('sesh: recap counts the game and the pickling',
      !!seshDetail.json.seshAwards && seshDetail.json.seshAwards.games === 1 && seshDetail.json.seshAwards.pickles.length === 1);
    check('sesh: recap names a Big Dill with 1 win',
      !!seshDetail.json.seshAwards.winner && seshDetail.json.seshAwards.winner.count === 1);
    const endByOther = await req('POST', `/api/crews/${sesh.id}/end`, { playerId: larry.id });
    check('sesh: a non-creator cannot end it', endByOther.status === 403);
    const endOk = await req('POST', `/api/crews/${sesh.id}/end`, { playerId: adds[0].id });
    check('sesh: the creator ends it', endOk.status === 200 && endOk.json.ended === true);
    const sg2 = await req('POST', '/api/games', {
      crewId: sesh.id, submittedBy: adds[0].id, partnerId: larry.id, opp1Id: adds[1].id, opp2Id: fourth.id,
      scoreMine: 11, scoreOpp: 5,
    });
    check('sesh: logging into an ended sesh is blocked', sg2.status === 400);
    const endCrew = await req('POST', `/api/crews/${tCrew.id}/end`, { playerId: larry.id });
    check('crews: a regular crew cannot be ended', endCrew.status === 400);

    // 13. A removed player's phone number is free again: removal nulls the
    // phone, so the duplicate guard must not block a fresh sign-up with it.
    const tempP = await req('POST', '/api/players', { name: 'Temp Player', officialDupr: 3.25, phone: '480-555-7777' });
    check('temp player created', tempP.status === 201);
    const tempDel = await req('DELETE', `/api/players/${tempP.json.player.id}`);
    check('temp player removed', tempDel.status === 200);
    const tempRe = await req('POST', '/api/players', { name: 'Temp Player', officialDupr: 3.25, phone: '(480) 555-7777' });
    check('removed phone can sign up fresh (no false duplicate)', tempRe.status === 201);

    // 14. Best partner = most wins together; ties broken by record together
    // (win %), then by the most recent game together.
    const bpNames = ['Partner Subject', 'Partner Alpha', 'Partner Bravo', 'Partner Opp One', 'Partner Opp Two'];
    const bpP = [];
    for (const [i, name] of bpNames.entries()) {
      const r = await req('POST', '/api/players', { name, officialDupr: 3.5, phone: `480-555-021${i}` });
      await req('POST', '/api/crews/join', { playerId: r.json.player.id, code: 'OCOTILLO-PPBR' });
      bpP.push(r.json.player);
    }
    const [bS, bA, bB, bO1, bO2] = bpP;
    await req('POST', '/api/games', { crewId, submittedBy: bS.id, partnerId: bA.id, opp1Id: bO1.id, opp2Id: bO2.id, scoreMine: 11, scoreOpp: 5 });
    await req('POST', '/api/games', { crewId, submittedBy: bS.id, partnerId: bB.id, opp1Id: bO1.id, opp2Id: bO2.id, scoreMine: 11, scoreOpp: 5 });
    let bpNow = (await req('GET', `/api/players/${bS.id}`)).json.player.stats.bestPartner;
    check('best partner: tied wins and record goes to the most recent partner',
      !!bpNow && bpNow.name === 'Partner Bravo' && bpNow.wins === 1 && bpNow.games === 1);
    await req('POST', '/api/games', { crewId, submittedBy: bS.id, partnerId: bA.id, opp1Id: bO1.id, opp2Id: bO2.id, scoreMine: 5, scoreOpp: 11 });
    bpNow = (await req('GET', `/api/players/${bS.id}`)).json.player.stats.bestPartner;
    check('best partner: a worse record together loses the tie despite a newer game',
      !!bpNow && bpNow.name === 'Partner Bravo' && bpNow.wins === 1 && bpNow.games === 1);

    // 17. Players directory + general sign-up (Dec 9, 2026): everyone with
    // a card is findable from the Players tab, and /join signs a new player
    // up with NO crew attached.
    const dirAll = await req('GET', `/api/players/directory?by=${larry.id}`);
    check('directory: lists everyone with a card',
      dirAll.status === 200 && dirAll.json.results.length >= 5 && dirAll.json.results.some(r => r.id === larry.id),
      JSON.stringify(dirAll.json).slice(0, 160));
    check('directory: results carry no phone field', dirAll.json.results.every(r => !('phone' in r)));
    check('directory: crew names ride along for context',
      dirAll.json.results.some(r => r.id === larry.id && (r.crews || []).includes('Ocotillo Crew')));
    const dirSearch = await req('GET', `/api/players/directory?by=${larry.id}&q=${encodeURIComponent('solo')}`);
    check('directory: search finds a player by name',
      dirSearch.status === 200 && dirSearch.json.results.some(r => r.name === 'Solo Cardholder'));
    const dirBad = await req('GET', '/api/players/directory?by=99999');
    check('directory: requires a real cardholder', dirBad.status === 404);
    const dirA = await req('POST', '/api/players', { name: 'Dir Alice', officialDupr: 3.5, phone: '480-555-0201' });
    const dirB = await req('POST', '/api/players', { name: 'Dir Bob', officialDupr: 3.6, phone: '480-555-0202' });
    const dirCrew = await req('POST', '/api/crews', { playerId: dirA.json.player.id, name: 'Dir Test Crew', kind: 'crew' });
    const dirAdd = await req('POST', `/api/crews/${dirCrew.json.crew.id}/add-member`, { playerId: dirA.json.player.id, memberId: dirB.json.player.id });
    check('directory: a crew member can add ANY existing cardholder (no shared crew required)',
      dirAdd.status === 201 || (dirAdd.status === 200 && !dirAdd.json.alreadyMember), JSON.stringify(dirAdd.json).slice(0, 160));
    const genJoinPage = await fetch(BASE + '/join');
    const genJoinHtml = await genJoinPage.text();
    check('general sign-up page serves at /join (no crew code)', genJoinPage.status === 200 && genJoinHtml.includes('view-onboard'));
    check('Players tab + general sign-up handling are in the client',
      homeHtml.includes('data-view="players"') && homeHtml.includes('id="view-players"') &&
      appJsRes.text.includes("=== '/join'") && appJsRes.text.includes('renderDirectory') &&
      homeHtml.includes('id="pv-add"') && homeHtml.includes('id="dir-invite-toggle"') &&
      homeHtml.includes('id="dir-invite-body"') &&
      homeHtml.indexOf('id="dir-invite-toggle"') < homeHtml.indexOf('id="dir-query"'));
    check('Crew activity is a collapsed drop-down (toggle + hidden body)',
      homeHtml.includes('id="activity-toggle"') && homeHtml.includes('id="activity-body"') &&
      appJsRes.text.includes("$('activity-toggle')"));
    check('My games on the home page is a collapsed drop-down (toggle + hidden body)',
      homeHtml.includes('id="mygames-toggle"') && homeHtml.includes('id="mygames-body"') &&
      appJsRes.text.includes("$('mygames-toggle')"));
    check('Share-my-trend and Check-in buttons are gone from the player card',
      !homeHtml.includes('btn-share-trend') && !homeHtml.includes('btn-checkin') &&
      !appJsRes.text.includes('btn-share-trend') && !appJsRes.text.includes('btn-checkin'));
    check('Crew page: award history is a collapsed drop-down, daily cards show no recent strips, picker sits above the awards',
      homeHtml.includes('id="awhist-toggle"') && homeHtml.includes('id="awhist-body"') &&
      appJsRes.text.includes("$('awhist-toggle')") &&
      !homeHtml.includes('-recent') &&
      homeHtml.indexOf('⚡ Quick Add') < homeHtml.indexOf('data-award-card="pimp"') &&
      homeHtml.indexOf('➕ Invite a new player') < homeHtml.indexOf('data-award-card="pimp"') &&
      homeHtml.includes('id="invite-toggle"') && homeHtml.includes('id="invite-body"') &&
      appJsRes.text.includes("$('invite-toggle')"));
    check('No create-a-card-for-someone-else UI (Add a regular + courtside quick-add gone; existing-cardholder adds stay)',
      !homeHtml.includes('Add a regular') && !homeHtml.includes('id="qa-add"') && !homeHtml.includes('id="ar-add"') &&
      !homeHtml.includes('quickadd') && !appJsRes.text.includes('quickadd') &&
      homeHtml.includes('⚡ Quick Add') && homeHtml.includes('➕ Invite a new player') && appJsRes.text.includes('add-member'));
    check('Player card meta shows join date + games (no crew list)',
      appJsRes.text.includes('fmtDate') && appJsRes.text.includes('Joined ${fmtDate(me.createdAt)}') &&
      appJsRes.text.includes('Joined ${fmtDate(p.createdAt)}') && !appJsRes.text.includes('crewNames} •'));
    check('Pickle Ninja belt badge: belt helpers in app.js, badge slots + ladder legend in home HTML, meta no longer repeats games',
      appJsRes.text.includes('beltFor') && appJsRes.text.includes('ninjaSvg') && appJsRes.text.includes('beltBadgeHtml') &&
      appJsRes.text.includes('Black Belt') && appJsRes.text.includes('Red Belt') && appJsRes.text.includes('beltMiniHtml') &&
      homeHtml.includes('Bruce Leroy') && homeHtml.includes("Sho'nuff") &&
      homeHtml.includes('id="my-belt"') && homeHtml.includes('id="pv-belt"') && homeHtml.includes('id="my-next-belt"') &&
      homeHtml.includes('id="belts-heading"') && appJsRes.text.includes('openBelts') &&
      appJsRes.text.includes("$('my-belt').addEventListener('click', openBelts)") &&
      appJsRes.text.includes("$('pv-belt').addEventListener('click', openBelts)") &&
      homeHtml.includes('Pickle Ninja belts') && homeHtml.includes("don't bet lunch") &&
      !appJsRes.text.includes('Joined ${fmtDate(me.createdAt)} •') && !appJsRes.text.includes('Joined ${fmtDate(p.createdAt)} •'));
    check('Logo placement: header (54px badge, safe-area top padding) + footer sign-off — NO badge seal on the player cards (Larry, Dec 9, 2026)',
      homeHtml.includes('class="app-footer"') && homeHtml.includes('PPI — Pickup Pickleball Index') &&
      !homeHtml.includes('card-seal') && homeHtml.includes('class="topbar"') &&
      cssText.includes('.brand-badge { width: 54px') && cssText.includes('.app-footer img { width: 56px') &&
      cssText.includes('env(safe-area-inset-top'));
    check('Formula framing: closely mirroring established pickleball rating systems, but with a signature formula purpose-built for pickup pickleball (Larry, Dec 9, 2026)',
      homeHtml.includes('closely mirroring established pickleball rating systems') && homeHtml.includes('signature formula purpose-built for pickup pickleball'));
    check('Rating framing: built for pickup pickleball, with no unofficial label or official-status claim (Larry, Dec 10, 2026)',
      homeHtml.includes('the rating system built for pickup pickleball') &&
      appJsRes.text.includes('the rating system built for pickup pickleball') &&
      !homeHtml.toLowerCase().includes('unofficial') && !appJsRes.text.toLowerCase().includes('unofficial'));
    check('Baseline & rebaseline is a collapsed drop-down holding rebaseline + start-over; Remove me stands alone after it',
      homeHtml.includes('id="rebaseline-toggle"') && homeHtml.includes('id="rebaseline-body"') &&
      appJsRes.text.includes("$('rebaseline-toggle')") &&
      homeHtml.indexOf('id="btn-startover"') > homeHtml.indexOf('id="rebaseline-body"') &&
      homeHtml.indexOf('id="btn-remove-me"') > homeHtml.indexOf('id="btn-startover"'));

    // 18. Quick picker + crew-less Quick Games (Dec 9, 2026): the picker is
    // a step INSIDE the existing Log view (no new tab/button); choosing
    // "Log a quick game" logs a one-off game with crew_id NULL between any
    // four active cardholders, found by searching the whole directory.
    const homeHtml3 = await (await fetch(BASE + '/')).text();
    const appJs3 = await (await fetch(BASE + '/app.js')).text();
    check('quick picker: lives inside the existing Log view, tab bar unchanged (4 tabs)',
      homeHtml3.includes('id="log-picker-card"') && homeHtml3.includes('id="log-pick-quick"') &&
      homeHtml3.includes('Log a quick game') && homeHtml3.includes('id="log-change-context"') &&
      (homeHtml3.match(/data-view=/g) || []).length === 4 &&
      appJs3.includes('function pickLogQuick') && appJs3.includes('function pickLogCrew'));
    check('quick game flow: partner/opponent steps search the directory, no-card hint points at /join',
      homeHtml3.includes('id="qg-partner-search"') && homeHtml3.includes('id="qg-opp-search"') &&
      homeHtml3.includes('Step 1 — Find your partner') && homeHtml3.includes('Step 2 — Find your two opponents') &&
      appJs3.includes('runQuickSearch') && appJs3.includes('ppbr.onrender.com/join'));
    check('quick game team boxes: your tile always first in the green box, picked tiles STAY in the boxes (Larry, Dec 9, 2026)',
      homeHtml3.includes('id="qg-partner-slot" class="slot tiles-slot"') && homeHtml3.includes('id="qg-opp-slot" class="slot tiles-slot"') &&
      appJs3.includes('function qSlotTile') && appJs3.includes("qSlotTile(me, 'you'") &&
      appJs3.includes('their tile lands here, next to yours') && appJs3.includes('their tiles stay here'));
    check('quick game results: a picked player\'s tile disappears from the search results — no duplicate third tile (Larry, Dec 9, 2026)',
      appJs3.includes("qPicks.partner ? [] : qPartnerResults") &&
      appJs3.includes('qOppResults.filter(p => !qPicks.opps.includes(p.id))'));
    // Confirmations (Dec 9, 2026): removing your card and vetoing a game
    // both ask first via a modal; the destructive call only happens after
    // Yes. Undo-veto gets NO modal.
    check('confirm: veto asks "Are you sure" in a modal before calling the veto endpoint',
      homeHtml3.includes('id="veto-modal"') && homeHtml3.includes('Are you sure you want to veto this game?') &&
      homeHtml3.includes('id="veto-yes"') && homeHtml3.includes('id="veto-no"') &&
      appJs3.includes('pendingVetoId') && appJs3.includes('async function doVeto'));
    check('confirm: undo-veto does NOT route through the veto modal',
      !appJs3.slice(appJs3.indexOf('async function unvetoGame'), appJs3.indexOf('async function unvetoGame') + 700).includes('veto-modal'));
    check('confirm: removing your card asks first and explains games stay saved / restorable by phone',
      homeHtml3.includes('id="remove-modal"') &&
      homeHtml3.includes('Are you sure you want to delete your player card?') &&
      homeHtml3.includes('your games stay saved') && homeHtml3.includes('same phone number') &&
      homeHtml3.includes('Yes, delete my card') && homeHtml3.includes('id="remove-cancel"') &&
      appJs3.includes("$('remove-modal').classList.remove('hidden')"));

    const qDefs = [['Quick Ann', 3.50, '480-555-0311'], ['Quick Ben', 3.60, '480-555-0312'],
      ['Quick Cat', 3.70, '480-555-0313'], ['Quick Dan', 3.80, '480-555-0314'], ['Quick Eve', 3.55, '480-555-0315']];
    const qP = [];
    for (const [name, d, phone] of qDefs) {
      const r = await req('POST', '/api/players', { name, officialDupr: d, phone });
      qP.push(r.json.player);
    }
    const [qA, qB, qC, qD, qE] = qP;
    check('quick game setup: five cardholders created with no crew at all',
      qP.every(p => !!p) && ((await req('GET', `/api/players/${qA.id}`)).json.crews || []).length === 0);
    const qBefore = {};
    for (const p of [qA, qB, qC, qD]) qBefore[p.id] = (await req('GET', `/api/players/${p.id}`)).json.player.ppbr;
    const qg1 = await req('POST', '/api/games', {
      submittedBy: qA.id, partnerId: qB.id, opp1Id: qC.id, opp2Id: qD.id, scoreMine: 11, scoreOpp: 6,
    });
    check('quick game: created with NO crewId, counts immediately, crewId is null',
      qg1.status === 201 && qg1.json.game.status === 'counted' && qg1.json.game.crewId === null,
      JSON.stringify(qg1.json).slice(0, 200));
    let qMoved = true; const qAfter = {};
    for (const p of [qA, qB, qC, qD]) {
      qAfter[p.id] = (await req('GET', `/api/players/${p.id}`)).json.player.ppbr;
      if (qAfter[p.id] === qBefore[p.id]) qMoved = false;
    }
    check('quick game: all four PPIs moved, winners up and losers down',
      qMoved && qAfter[qA.id] > qBefore[qA.id] && qAfter[qB.id] > qBefore[qB.id] &&
      qAfter[qC.id] < qBefore[qC.id] && qAfter[qD.id] < qBefore[qD.id],
      JSON.stringify(qAfter));
    const qHist = await req('GET', `/api/players/${qA.id}/history`);
    check('quick game: rating history row written for the game',
      qHist.json.history.some(r => r.type === 'game' && r.gameId === qg1.json.game.id));
    const qStats = (await req('GET', `/api/players/${qA.id}`)).json.player.stats;
    check('stats table shows Avg Diff + Underdog W and no PF/PA columns (Larry, Dec 9, 2026)',
      homeHtml.includes('Avg Diff') && homeHtml.includes('Underdog W') &&
      homeHtml.includes('id="stat-dogs"') && homeHtml.includes('id="pv-stat-dogs"') &&
      !homeHtml.includes('id="stat-pf"') && !homeHtml.includes('id="pv-stat-pf"') &&
      appJsRes.text.includes('avgPointDiff') && appJsRes.text.includes('underdogWins') &&
      appJsRes.text.includes("loadShareImg('/icon-512.png')"));
    check('quick game: lifetime stats include it (1 win, 11–6 points)',
      !!qStats && qStats.wins === 1 && qStats.pointsFor === 11 && qStats.pointsAgainst === 6);
    const qGamesList = await req('GET', `/api/players/${qA.id}/games`);
    const qgv = qGamesList.json.games.find(g => g.id === qg1.json.game.id);
    check('quick game: shows in the player\'s games with veto available', !!qgv && qgv.canVeto === true);

    // Leak test: a quick game SHUTOUT played by four Ocotillo Crew members
    // must not touch that crew's awards, award history, or activity feed.
    const crewBeforeQ = await req('GET', `/api/crews/${crewId}`);
    const picklesBeforeQ = ((crewBeforeQ.json.dailyPickles || []).find(d => d.date === crewBeforeQ.json.surgeToday) || { games: [] }).games.length;
    const q2Before = {};
    for (const p of [larry, adds[0], adds[1], fourth]) q2Before[p.id] = (await req('GET', `/api/players/${p.id}`)).json.player.ppbr;
    const qg2 = await req('POST', '/api/games', {
      submittedBy: larry.id, partnerId: adds[0].id, opp1Id: adds[1].id, opp2Id: fourth.id, scoreMine: 11, scoreOpp: 0,
      // This intentionally repeats the sesh shutout above, so it carries the
      // same explicit confirmation the duplicate popup sends.
      confirmDuplicate: true,
    });
    check('quick game: shutout between crew members logs fine with no crewId',
      qg2.status === 201 && qg2.json.game.crewId === null);
    const q2After = {};
    for (const p of [larry, adds[0], adds[1], fourth]) q2After[p.id] = (await req('GET', `/api/players/${p.id}`)).json.player.ppbr;
    check('quick game: the four members\' PPIs still moved (it counts — just not for the crew)',
      [larry, adds[0], adds[1], fourth].every(p => q2After[p.id] !== q2Before[p.id]));
    const crewAfterQ = await req('GET', `/api/crews/${crewId}`);
    const picklesAfterQ = ((crewAfterQ.json.dailyPickles || []).find(d => d.date === crewAfterQ.json.surgeToday) || { games: [] }).games.length;
    check('quick game: crew awards, award history and activity are completely untouched',
      picklesAfterQ === picklesBeforeQ &&
      JSON.stringify(crewAfterQ.json.dailyMovers) === JSON.stringify(crewBeforeQ.json.dailyMovers) &&
      JSON.stringify(crewAfterQ.json.awardHistory) === JSON.stringify(crewBeforeQ.json.awardHistory) &&
      crewAfterQ.json.activity.length === crewBeforeQ.json.activity.length,
      `pickles ${picklesBeforeQ}->${picklesAfterQ}, activity ${crewBeforeQ.json.activity.length}->${crewAfterQ.json.activity.length}`);

    // Veto + undo-veto work on a quick game exactly like a crew game.
    const qVeto = await req('POST', `/api/games/${qg2.json.game.id}/veto`, { playerId: adds[1].id });
    check('quick game: veto by one of the four succeeds', qVeto.status === 200 && qVeto.json.game.status === 'voided');
    let qReversed = true;
    for (const p of [larry, adds[0], adds[1], fourth]) {
      const now = (await req('GET', `/api/players/${p.id}`)).json.player.ppbr;
      if (Math.abs(now - q2Before[p.id]) > 0.0005) qReversed = false;
    }
    check('quick game: veto reversed all four PPIs', qReversed);
    const qUnveto = await req('POST', `/api/games/${qg2.json.game.id}/unveto`, { playerId: adds[1].id });
    check('quick game: undo-veto by the vetoer succeeds', qUnveto.status === 200 && qUnveto.json.game.status === 'counted');
    let qRestored = true;
    for (const p of [larry, adds[0], adds[1], fourth]) {
      const now = (await req('GET', `/api/players/${p.id}`)).json.player.ppbr;
      if (Math.abs(now - q2After[p.id]) > 0.0005) qRestored = false;
    }
    check('quick game: undo-veto restored all four PPIs', qRestored);

    // A submitter who is not one of the four players cannot log the game.
    const npGame = await req('POST', '/api/games', {
      a1Id: qA.id, a2Id: qB.id, b1Id: qC.id, b2Id: qD.id, submittedBy: qE.id, scoreMine: 11, scoreOpp: 5,
    });
    check('quick game: non-participant submitter rejected', npGame.status === 403, JSON.stringify(npGame.json).slice(0, 160));
    const partGame = await req('POST', '/api/games', {
      a1Id: qA.id, a2Id: qB.id, b1Id: qC.id, b2Id: qD.id, submittedBy: qB.id, scoreMine: 11, scoreOpp: 8,
    });
    check('quick game: a participant (a2) can log via the explicit form, teams preserved',
      partGame.status === 201 && partGame.json.game.teamA.includes(qA.name) && partGame.json.game.teamA.includes(qB.name),
      JSON.stringify(partGame.json).slice(0, 200));

    // A removed player's card cannot be used in a quick game.
    const tempQ = await req('POST', '/api/players', { name: 'Quick Temp', officialDupr: 3.3, phone: '480-555-0316' });
    await req('DELETE', `/api/players/${tempQ.json.player.id}`);
    const rmGame = await req('POST', '/api/games', {
      submittedBy: qA.id, partnerId: qB.id, opp1Id: qC.id, opp2Id: tempQ.json.player.id, scoreMine: 11, scoreOpp: 5,
    });
    check('quick game: a removed player is rejected', rmGame.status === 400, JSON.stringify(rmGame.json).slice(0, 160));

    // 19. Announcement banner + feedback (Larry, Dec 9, 2026): the banner
    // copy rotates every 3 days from a built-in pool; a phone-gated admin
    // post overrides it for 3 days; feedback lands in a gated list.
    const homeHtml4 = await (await fetch(BASE + '/')).text();
    const appJs4 = await (await fetch(BASE + '/app.js')).text();
    check('announcement: banner card + feedback view in the page, tab bar still 4 tabs',
      homeHtml4.includes('id="announce-card"') && homeHtml4.includes('id="btn-feedback-open"') &&
      homeHtml4.includes('id="view-feedback"') && homeHtml4.includes('id="fb-message"') &&
      (homeHtml4.match(/data-view=/g) || []).length === 4);
    check('announcement: client rests a dismissal 4 days per message id (Larry, Dec 9, 2026)',
      appJs4.includes('ppbr_announce_dismissed') && appJs4.includes('4 * 86400000') &&
      appJs4.includes('function loadAnnouncement') && appJs4.includes('async function sendFeedback'));
    const annRot = await req('GET', '/api/announcement');
    check('announcement: rotation serves a message with no admin post',
      annRot.status === 200 && !!annRot.json.announcement &&
      String(annRot.json.announcement.id).startsWith('rot-') && !annRot.json.announcement.text.includes('Larry'),
      JSON.stringify(annRot.json).slice(0, 160));
    const annBad = await req('POST', '/api/admin/announcement', { playerId: larry.id, phone: '480-555-0000', text: 'Nope' });
    check('announcement: wrong phone cannot post (403)', annBad.status === 403);
    const annSet = await req('POST', '/api/admin/announcement', { playerId: larry.id, phone: '480-824-8218', text: 'One-off test announcement' });
    check('announcement: admin post accepted', annSet.status === 200 && annSet.json.ok === true);
    const annNow = await req('GET', '/api/announcement');
    check('announcement: fresh admin post overrides the rotation',
      annNow.json.announcement.text === 'One-off test announcement' && annNow.json.announcement.id === annSet.json.announcement.id);
    const fbGhost = await req('POST', '/api/feedback', { playerId: 99999, message: 'boo' });
    check('feedback: unknown player rejected (404)', fbGhost.status === 404);
    const fbEmpty = await req('POST', '/api/feedback', { playerId: larry.id, message: '   ' });
    check('feedback: empty message rejected (400)', fbEmpty.status === 400);
    const fbOk = await req('POST', '/api/feedback', { playerId: larry.id, name: 'Larry', message: 'The belts are a big dill.' });
    check('feedback: a cardholder can send feedback', fbOk.status === 200 && fbOk.json.ok === true);
    const fbListBad = await req('POST', '/api/admin/feedback-list', { playerId: larry.id, phone: '480-555-0000' });
    check('feedback: wrong phone cannot read the list (403)', fbListBad.status === 403);
    const fbList = await req('POST', '/api/admin/feedback-list', { playerId: larry.id, phone: '480-824-8218' });
    check('feedback: gated list returns the note with the sender name',
      fbList.status === 200 && fbList.json.feedback.length === 1 &&
      fbList.json.feedback[0].message === 'The belts are a big dill.' &&
      fbList.json.feedback[0].player_name === 'Larry Rother');

    // 20. Duplicate-game guard (Larry, Dec 10, 2026): identical teams and
    // score inside 24 hours stop at a confirmation popup, even when another
    // player enters it from the other side of the net. Confirming logs the
    // genuine rematch; changed scores/partnerships, voided games, and games
    // older than 24 hours go straight through.
    check('duplicate game: popup and explicit confirmation are wired in the client',
      homeHtml4.includes('id="duplicate-game-modal"') &&
      homeHtml4.includes('It looks like this game was already logged. Are you sure you want to log it?') &&
      appJs4.includes("e.data.code === 'POSSIBLE_DUPLICATE_GAME'") &&
      appJs4.includes('confirmDuplicate: true'));
    const dupPlayers = [];
    for (const [name, phone] of [['Duplicate Ann', '480-555-0401'], ['Duplicate Ben', '480-555-0402'],
      ['Duplicate Cat', '480-555-0403'], ['Duplicate Dan', '480-555-0404']]) {
      const created = await req('POST', '/api/players', { name, officialDupr: 3.5, phone });
      dupPlayers.push(created.json.player);
    }
    const [dA, dB, dC, dD] = dupPlayers;
    const dupFirst = await req('POST', '/api/games', {
      submittedBy: dA.id, partnerId: dB.id, opp1Id: dC.id, opp2Id: dD.id, scoreMine: 11, scoreOpp: 6,
    });
    check('duplicate game: first score logs normally', dupFirst.status === 201);
    const dupRatingBefore = (await req('GET', `/api/players/${dA.id}`)).json.player.ppbr;
    const dupSecond = await req('POST', '/api/games', {
      // Another player, from the losing team, with both teams' player order
      // swapped: 6-11 here is exactly the 11-6 game above.
      submittedBy: dD.id, partnerId: dC.id, opp1Id: dB.id, opp2Id: dA.id, scoreMine: 6, scoreOpp: 11,
    });
    check('duplicate game: identical teams and score inside 24 hours require confirmation',
      dupSecond.status === 409 && dupSecond.json.code === 'POSSIBLE_DUPLICATE_GAME' &&
      dupSecond.json.existingGame.id === dupFirst.json.game.id &&
      dupSecond.json.existingGame.submittedByName === 'Duplicate Ann',
      JSON.stringify(dupSecond.json).slice(0, 220));
    const dupAfterWarning = (await req('GET', `/api/players/${dA.id}`)).json.player;
    check('duplicate game: warning happens before ratings or game count move',
      dupAfterWarning.ppbr === dupRatingBefore && dupAfterWarning.gamesPlayed === 1);
    const dupConfirmed = await req('POST', '/api/games', {
      submittedBy: dD.id, partnerId: dC.id, opp1Id: dB.id, opp2Id: dA.id, scoreMine: 6, scoreOpp: 11,
      confirmDuplicate: true,
    });
    check('duplicate game: explicit confirmation logs a genuine identical rematch',
      dupConfirmed.status === 201 && dupConfirmed.json.game.status === 'counted');
    const dupDifferentScore = await req('POST', '/api/games', {
      submittedBy: dA.id, partnerId: dB.id, opp1Id: dC.id, opp2Id: dD.id, scoreMine: 11, scoreOpp: 7,
    });
    check('duplicate game: same teams with a different score need no warning', dupDifferentScore.status === 201);
    const dupDifferentTeams = await req('POST', '/api/games', {
      submittedBy: dA.id, partnerId: dC.id, opp1Id: dB.id, opp2Id: dD.id, scoreMine: 11, scoreOpp: 6,
    });
    check('duplicate game: same score with different partnerships needs no warning', dupDifferentTeams.status === 201);
    const dupVoided = await req('POST', '/api/games', {
      submittedBy: dA.id, partnerId: dB.id, opp1Id: dC.id, opp2Id: dD.id, scoreMine: 11, scoreOpp: 2,
    });
    await req('POST', `/api/games/${dupVoided.json.game.id}/veto`, { playerId: dC.id });
    const dupAfterVoid = await req('POST', '/api/games', {
      submittedBy: dC.id, partnerId: dD.id, opp1Id: dA.id, opp2Id: dB.id, scoreMine: 2, scoreOpp: 11,
    });
    check('duplicate game: a voided game does not trigger the warning', dupAfterVoid.status === 201);

    const oldPlayers = [];
    for (const [name, phone] of [['Old Ann', '480-555-0411'], ['Old Ben', '480-555-0412'],
      ['Old Cat', '480-555-0413'], ['Old Dan', '480-555-0414']]) {
      const created = await req('POST', '/api/players', { name, officialDupr: 3.5, phone });
      oldPlayers.push(created.json.player);
    }
    const [oA, oB, oC, oD] = oldPlayers;
    const oldGame = await req('POST', '/api/games', {
      submittedBy: oA.id, partnerId: oB.id, opp1Id: oC.id, opp2Id: oD.id, scoreMine: 11, scoreOpp: 4,
    });
    const { DatabaseSync } = require('node:sqlite');
    const scratch = new DatabaseSync(DB);
    scratch.prepare('UPDATE games SET created_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), oldGame.json.game.id);
    scratch.close();
    const oldRepeat = await req('POST', '/api/games', {
      submittedBy: oC.id, partnerId: oD.id, opp1Id: oA.id, opp2Id: oB.id, scoreMine: 4, scoreOpp: 11,
    });
    check('duplicate game: identical score older than 24 hours needs no warning', oldRepeat.status === 201);

    // 21. Awards visibility (Larry, Dec 10, 2026): a regular crew's OR a
    // Quick Pickle Sesh's creator chooses at creation and can change it
    // later; every
    // member also has their own persistent show/hide choice. Display only —
    // the API keeps computing the awards and history while they are hidden.
    check('awards visibility: creation, personal, creator, and history controls are wired with no new tab',
      homeHtml4.includes('id="new-crew-show-awards" type="checkbox" checked') &&
      homeHtml4.includes('Show daily awards for this crew') &&
      homeHtml4.includes('id="my-show-awards"') && homeHtml4.includes('Show daily awards on my screen') &&
      homeHtml4.includes('id="crew-show-awards"') && homeHtml4.includes('id="award-history-card"') &&
      (homeHtml4.match(/data-view=/g) || []).length === 4 &&
      appJs4.includes('function renderAwardSettings') && appJs4.includes('function applyAwardVisibility') &&
      appJs4.includes("'awards-setting'") && appJs4.includes("'my-awards-setting'") &&
      appJs4.includes('myBox.disabled = !crewOn') &&
      appJs4.includes("showAwards: $('new-crew-show-awards').checked"));
    const ocotilloAwards = await req('GET', `/api/crews/${crewId}?playerId=${larry.id}`);
    check('awards visibility: seeded/existing crew and membership default ON',
      boot.json.crews[0].showAwards === true && ocotilloAwards.json.crew.showAwards === true &&
      ocotilloAwards.json.myShowAwards === true);
    const seededCrewWide = await req('POST', `/api/crews/${crewId}/awards-setting`, { playerId: larry.id, showAwards: false });
    check('awards visibility: an arbitrary member cannot change a seeded null-creator crew for everyone',
      seededCrewWide.status === 403);
    const ocotilloHide = await req('POST', `/api/crews/${crewId}/my-awards-setting`, { playerId: larry.id, showAwards: false });
    const ocotilloHidden = await req('GET', `/api/crews/${crewId}?playerId=${larry.id}`);
    check('awards visibility: a member can hide awards in an existing crew while award data remains',
      ocotilloHide.status === 200 && ocotilloHidden.json.crew.showAwards === true &&
      ocotilloHidden.json.myShowAwards === false && ocotilloHidden.json.awardHistory.length > 0);
    const ocotilloShow = await req('POST', `/api/crews/${crewId}/my-awards-setting`, { playerId: larry.id, showAwards: true });
    check('awards visibility: that member can show their awards again',
      ocotilloShow.status === 200 && ocotilloShow.json.myShowAwards === true);

    const awardPlayers = [];
    for (const [name, phone] of [['Awards Ann', '480-555-0421'], ['Awards Ben', '480-555-0422'],
      ['Awards Cat', '480-555-0423'], ['Awards Dan', '480-555-0424'], ['Awards Eve', '480-555-0425']]) {
      const created = await req('POST', '/api/players', { name, officialDupr: 3.5, phone });
      awardPlayers.push(created.json.player);
    }
    const [awA, awB, awC, awD, awE] = awardPlayers;
    const badAwardsCreate = await req('POST', '/api/crews', {
      playerId: awA.id, name: 'Bad Awards Setting', kind: 'crew', showAwards: 'no',
    });
    check('awards visibility: non-boolean creation setting is rejected', badAwardsCreate.status === 400);
    const awardsOffCreate = await req('POST', '/api/crews', {
      playerId: awA.id, name: 'Quiet Awards Crew', kind: 'crew', showAwards: false,
    });
    const quietCrew = awardsOffCreate.json.crew;
    check('awards visibility: regular crew can be created with awards OFF',
      awardsOffCreate.status === 201 && quietCrew.showAwards === false && quietCrew.myShowAwards === true);
    for (const p of [awB, awC, awD]) {
      await req('POST', '/api/crews/join', { playerId: p.id, code: quietCrew.joinCode });
    }
    const quietGame = await req('POST', '/api/games', {
      crewId: quietCrew.id, submittedBy: awA.id, partnerId: awB.id, opp1Id: awC.id, opp2Id: awD.id,
      scoreMine: 11, scoreOpp: 0,
    });
    const quietHidden = await req('GET', `/api/crews/${quietCrew.id}?playerId=${awB.id}`);
    check('awards visibility: hidden crew still counts games and returns daily awards plus history',
      quietGame.status === 201 && quietHidden.json.crew.showAwards === false &&
      quietHidden.json.dailyMovers.length > 0 && quietHidden.json.dailyPickles.length > 0 &&
      quietHidden.json.awardHistory.length > 0 && quietHidden.json.roster.length === 4);
    const nonCreatorCrewWide = await req('POST', `/api/crews/${quietCrew.id}/awards-setting`, { playerId: awB.id, showAwards: true });
    const nonMemberPersonal = await req('POST', `/api/crews/${quietCrew.id}/my-awards-setting`, { playerId: awE.id, showAwards: false });
    const nonMemberCrewWide = await req('POST', `/api/crews/${quietCrew.id}/awards-setting`, { playerId: awE.id, showAwards: true });
    const badAwardsToggle = await req('POST', `/api/crews/${quietCrew.id}/awards-setting`, { playerId: awA.id, showAwards: 'yes' });
    check('awards visibility: non-creator, non-member, and non-boolean changes are rejected',
      nonCreatorCrewWide.status === 403 && nonMemberPersonal.status === 403 &&
      nonMemberCrewWide.status === 403 && badAwardsToggle.status === 400);
    const creatorOn = await req('POST', `/api/crews/${quietCrew.id}/awards-setting`, { playerId: awA.id, showAwards: true });
    const quietOn = await req('GET', `/api/crews/${quietCrew.id}?playerId=${awB.id}`);
    check('awards visibility: creator can turn the crew setting on later',
      creatorOn.status === 200 && creatorOn.json.showAwards === true && quietOn.json.crew.showAwards === true);
    const benHide = await req('POST', `/api/crews/${quietCrew.id}/my-awards-setting`, { playerId: awB.id, showAwards: false });
    const benHidden = await req('GET', `/api/crews/${quietCrew.id}?playerId=${awB.id}`);
    const annStillOn = await req('GET', `/api/crews/${quietCrew.id}?playerId=${awA.id}`);
    const benCrews = (await req('GET', `/api/players/${awB.id}`)).json.crews;
    check('awards visibility: personal hide persists for that member only and data remains',
      benHide.status === 200 && benHidden.json.myShowAwards === false &&
      benCrews.find(c => c.id === quietCrew.id).myShowAwards === false &&
      annStillOn.json.myShowAwards === true && benHidden.json.awardHistory.length > 0);
    await req('POST', `/api/crews/${quietCrew.id}/awards-setting`, { playerId: awA.id, showAwards: false });
    const bothOff = await req('GET', `/api/crews/${quietCrew.id}?playerId=${awB.id}`);
    await req('POST', `/api/crews/${quietCrew.id}/awards-setting`, { playerId: awA.id, showAwards: true });
    const personalRetained = await req('GET', `/api/crews/${quietCrew.id}?playerId=${awB.id}`);
    check('awards visibility: crew OFF hides for everyone without erasing the personal choice',
      bothOff.json.crew.showAwards === false && bothOff.json.myShowAwards === false &&
      personalRetained.json.crew.showAwards === true && personalRetained.json.myShowAwards === false);
    const benShow = await req('POST', `/api/crews/${quietCrew.id}/my-awards-setting`, { playerId: awB.id, showAwards: true });
    check('awards visibility: member can show awards again after hiding them',
      benShow.status === 200 && benShow.json.myShowAwards === true);
    await req('POST', `/api/crews/${quietCrew.id}/my-awards-setting`, { playerId: awB.id, showAwards: false });
    await req('POST', `/api/crews/${quietCrew.id}/leave`, { playerId: awB.id });
    await req('POST', '/api/crews/join', { playerId: awB.id, code: quietCrew.joinCode });
    const rejoined = await req('GET', `/api/crews/${quietCrew.id}?playerId=${awB.id}`);
    check('awards visibility: rejoining starts with the sane personal default ON',
      rejoined.json.myShowAwards === true);
    const awardsOnCreate = await req('POST', '/api/crews', {
      playerId: awA.id, name: 'Loud Awards Crew', kind: 'crew', showAwards: true,
    });
    const awardsDefaultCreate = await req('POST', '/api/crews', {
      playerId: awA.id, name: 'Default Awards Crew', kind: 'crew',
    });
    check('awards visibility: regular crews can be created explicitly ON and omitted defaults ON',
      awardsOnCreate.status === 201 && awardsOnCreate.json.crew.showAwards === true &&
      awardsDefaultCreate.status === 201 && awardsDefaultCreate.json.crew.showAwards === true);
    // Same toggle on Create a Sesh (Larry, Dec 10, 2026) — the crew-only
    // version is NOT complete. Static wiring first: the creation checkbox
    // is never hidden by kind, its wording follows the type, and hiding
    // awards touches only award presentation — never the sesh card, its
    // status line, or the End this sesh button (which sits outside the
    // #sesh-awards container in the HTML).
    const applyFn = appJs4.slice(appJs4.indexOf('function applyAwardVisibility'), appJs4.indexOf('function renderAwardSettings'));
    const newCrewFn = appJs4.slice(appJs4.indexOf('function renderNewCrewAwardsOption'), appJs4.indexOf('function renderMyCrews'));
    check('awards visibility: sesh creation checkbox stays visible with sesh wording, controls relabel',
      newCrewFn.includes("classList.remove('hidden')") && !newCrewFn.includes("toggle('hidden'") &&
      newCrewFn.includes('Show awards for this sesh') && newCrewFn.includes('Show daily awards for this crew') &&
      appJs4.includes("'Show awards on my screen'") && appJs4.includes("'Show awards for this sesh'") &&
      appJs4.includes('Awards are off for this sesh') &&
      homeHtml4.includes('id="new-crew-awards-label"') && homeHtml4.includes('id="crew-show-awards-label"'));
    check('awards visibility: hiding covers daily cards, history, and sesh breakdown but never End/status',
      applyFn.includes('[data-award-card]') && applyFn.includes('award-history-card') &&
      applyFn.includes("$('sesh-awards')") &&
      !applyFn.includes('btn-end-sesh') && !applyFn.includes('sesh-card') && !applyFn.includes('sesh-sub') &&
      homeHtml4.indexOf('<div id="sesh-awards"></div>') < homeHtml4.indexOf('id="btn-end-sesh"'));
    const badSeshCreate = await req('POST', '/api/crews', {
      playerId: awA.id, name: 'Bad Awards Sesh', kind: 'sesh', showAwards: 'no',
    });
    check('awards visibility: non-boolean sesh creation setting is rejected', badSeshCreate.status === 400);
    const awardsSesh = await req('POST', '/api/crews', {
      playerId: awA.id, name: 'Quiet Awards Sesh', kind: 'sesh', showAwards: false,
    });
    const quietSesh = awardsSesh.json.crew;
    check('awards visibility: sesh can be created with awards OFF and the choice persists',
      awardsSesh.status === 201 && quietSesh.kind === 'sesh' &&
      quietSesh.showAwards === false && quietSesh.myShowAwards === true);
    for (const p of [awB, awC, awD]) {
      await req('POST', '/api/crews/join', { playerId: p.id, code: quietSesh.joinCode });
    }
    const annPpbrBefore = (await req('GET', `/api/players/${awA.id}`)).json.player.ppbr;
    const quietSeshGame = await req('POST', '/api/games', {
      crewId: quietSesh.id, submittedBy: awA.id, partnerId: awC.id, opp1Id: awB.id, opp2Id: awD.id,
      scoreMine: 11, scoreOpp: 0,
    });
    const seshHidden = await req('GET', `/api/crews/${quietSesh.id}?playerId=${awB.id}`);
    check('awards visibility: hidden sesh still counts games/ratings and returns seshAwards, daily, and history',
      quietSeshGame.status === 201 && seshHidden.json.crew.showAwards === false &&
      seshHidden.json.seshAwards.games === 1 && !!seshHidden.json.seshAwards.pimp &&
      seshHidden.json.seshAwards.pickles.length === 1 &&
      seshHidden.json.dailyMovers.length > 0 && seshHidden.json.dailyPickles.length > 0 &&
      seshHidden.json.awardHistory.length > 0 && seshHidden.json.roster.length === 4 &&
      seshHidden.json.roster.find(r => r.id === awA.id).ppbr > annPpbrBefore);
    const seshNonCreator = await req('POST', `/api/crews/${quietSesh.id}/awards-setting`, { playerId: awB.id, showAwards: true });
    const seshNonMemberPersonal = await req('POST', `/api/crews/${quietSesh.id}/my-awards-setting`, { playerId: awE.id, showAwards: false });
    const seshNonMemberWide = await req('POST', `/api/crews/${quietSesh.id}/awards-setting`, { playerId: awE.id, showAwards: true });
    const seshBadToggle = await req('POST', `/api/crews/${quietSesh.id}/awards-setting`, { playerId: awA.id, showAwards: 'yes' });
    check('awards visibility: sesh non-creator, non-member, and non-boolean changes are rejected',
      seshNonCreator.status === 403 && seshNonMemberPersonal.status === 403 &&
      seshNonMemberWide.status === 403 && seshBadToggle.status === 400);
    const seshCreatorOn = await req('POST', `/api/crews/${quietSesh.id}/awards-setting`, { playerId: awA.id, showAwards: true });
    const seshOn = await req('GET', `/api/crews/${quietSesh.id}?playerId=${awB.id}`);
    check('awards visibility: sesh creator can turn awards on later and the same awards come back',
      seshCreatorOn.status === 200 && seshOn.json.crew.showAwards === true &&
      JSON.stringify(seshOn.json.seshAwards) === JSON.stringify(seshHidden.json.seshAwards) &&
      JSON.stringify(seshOn.json.awardHistory) === JSON.stringify(seshHidden.json.awardHistory));
    const seshBenHide = await req('POST', `/api/crews/${quietSesh.id}/my-awards-setting`, { playerId: awB.id, showAwards: false });
    const seshBenHidden = await req('GET', `/api/crews/${quietSesh.id}?playerId=${awB.id}`);
    const seshAnnOn = await req('GET', `/api/crews/${quietSesh.id}?playerId=${awA.id}`);
    const seshBenCrews = (await req('GET', `/api/players/${awB.id}`)).json.crews;
    check('awards visibility: sesh personal hide persists for that member only and data remains',
      seshBenHide.status === 200 && seshBenHidden.json.myShowAwards === false &&
      seshBenCrews.find(c => c.id === quietSesh.id).myShowAwards === false &&
      seshAnnOn.json.myShowAwards === true && seshBenHidden.json.seshAwards.games === 1 &&
      seshBenHidden.json.awardHistory.length > 0);
    await req('POST', `/api/crews/${quietSesh.id}/awards-setting`, { playerId: awA.id, showAwards: false });
    const seshBothOff = await req('GET', `/api/crews/${quietSesh.id}?playerId=${awB.id}`);
    await req('POST', `/api/crews/${quietSesh.id}/awards-setting`, { playerId: awA.id, showAwards: true });
    const seshPersonalRetained = await req('GET', `/api/crews/${quietSesh.id}?playerId=${awB.id}`);
    check('awards visibility: sesh OFF hides for everyone without erasing the personal choice',
      seshBothOff.json.crew.showAwards === false && seshBothOff.json.myShowAwards === false &&
      seshPersonalRetained.json.crew.showAwards === true && seshPersonalRetained.json.myShowAwards === false);
    const seshBenShow = await req('POST', `/api/crews/${quietSesh.id}/my-awards-setting`, { playerId: awB.id, showAwards: true });
    check('awards visibility: sesh member can show awards again after hiding them',
      seshBenShow.status === 200 && seshBenShow.json.myShowAwards === true);
    // Ending must stay usable while awards are hidden, and the ended sesh
    // keeps its (still toggleable) award data.
    await req('POST', `/api/crews/${quietSesh.id}/awards-setting`, { playerId: awA.id, showAwards: false });
    const seshEndHidden = await req('POST', `/api/crews/${quietSesh.id}/end`, { playerId: awA.id });
    const seshEnded = await req('GET', `/api/crews/${quietSesh.id}?playerId=${awA.id}`);
    const seshBackOn = await req('POST', `/api/crews/${quietSesh.id}/awards-setting`, { playerId: awA.id, showAwards: true });
    check('awards visibility: creator can end a hidden sesh; ended status and awards remain, toggle still works',
      seshEndHidden.status === 200 && !!seshEnded.json.crew.endedAt &&
      seshEnded.json.crew.showAwards === false && seshEnded.json.seshAwards.games === 1 &&
      seshBackOn.status === 200 && seshBackOn.json.showAwards === true);
    const seshOnCreate = await req('POST', '/api/crews', {
      playerId: awA.id, name: 'Loud Awards Sesh', kind: 'sesh', showAwards: true,
    });
    const seshDefaultCreate = await req('POST', '/api/crews', {
      playerId: awA.id, name: 'Default Awards Sesh', kind: 'sesh',
    });
    check('awards visibility: seshes can be created explicitly ON and omitted defaults ON',
      seshOnCreate.status === 201 && seshOnCreate.json.crew.showAwards === true &&
      seshDefaultCreate.status === 201 && seshDefaultCreate.json.crew.showAwards === true &&
      seshDefaultCreate.json.crew.myShowAwards === true);
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    for (const suffix of ['', '-wal', '-shm', '-journal']) { try { fs.unlinkSync(DB + suffix); } catch {} }
  }
  console.log(failures === 0 ? '\nALL SMOKE TESTS PASSED' : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
