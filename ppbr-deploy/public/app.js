'use strict';
/* PPI standalone — mobile web client. Vanilla JS, talks to /api on same origin. */

const $ = (id) => document.getElementById(id);
const store = {
  get meId() { return localStorage.getItem('ppbr_player_id'); },
  set meId(v) { v ? localStorage.setItem('ppbr_player_id', v) : localStorage.removeItem('ppbr_player_id'); },
};

let me = null;            // my player (publicPlayer shape)
let myCrews = [];         // crews I belong to
let crewDetail = null;    // current crew detail {crew, roster, activity}
let myGames = [];
let myHistory = [];
let graphMode = 'day';    // 'day' is the DEFAULT view
let picks = { partner: null, opps: [] };
/* Log-flow context: null = the picker step is showing (choose a crew/sesh
   or a quick game first). {type:'crew'} logs into the current crew with the
   roster-tile flow; {type:'quick'} is a crew-less one-off game where the
   partner and opponents are found by searching the whole player directory.
   The picker lives inside the Log view; the big Log game button jumps
   straight into a live sesh instead when there is one (Dec 11, 2026). */
let logContext = null;
let qPicks = { partner: null, opps: [] };
let qPartnerResults = [];
let qOppResults = [];
let qKnown = new Map(); // id -> player, so picked players keep their names after the search changes
let qPartnerTimer = null;
let qOppTimer = null;
let pendingJoinCode = null;
let generalSignup = false;
let playerBackView = 'crew';
let dupPlayer = null;     // existing card offered by the duplicate-phone popup
let pendingDuplicateGame = null; // exact score payload awaiting duplicate confirmation
let mySessions = [];          // scheduled sessions I'm in / waitlisted for / invited to (card calendar)
let myCurrentSeshes = [];     // live seshes I'm in right now, most recent first (server lifecycle)
let liveSeshPicker = null;    // >1 live sesh: the big Log button asks which court, once
let mySeshSessions = [];      // pending/recently-over scheduled seshes not represented by a started crew
let currentSession = null;    // session currently open in the session view
let sessionPollTimer = null;  // 10s live-spots poll, only while the session view is open
let sessionBusy = false;      // a join/leave/cancel/start request is in flight
let pendingSessionAction = null; // 'decline' | 'cancel' awaiting the confirm modal
let crewScreen = 'menu';      // Crews tab: 'menu' (seshes + crews + add) | 'detail' (one crew's page)
let rosterCrewId = null;      // roster dropdown resets collapsed when the crew/sesh changes
let joinedCrewId = null;      // just joined by link/code — land on that crew's page
let seshBackView = 'home';    // where Create a sesh was opened from
let seshBackCrewId = null;    // ...or the crew page it was opened from, to go straight back there
let sessionBackView = 'home'; // where a scheduled sesh was opened from

/* ---- Add to Home Screen (install) ---- */
let deferredInstall = null;
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; updateInstallBtn(); });
window.addEventListener('appinstalled', () => { deferredInstall = null; updateInstallBtn(); });
if ('serviceWorker' in navigator) { navigator.serviceWorker.register('/sw.js').catch(() => {}); }
function updateInstallBtn() {
  const b = $('btn-install');
  if (b) b.classList.toggle('hidden', isStandalone());
}

/* iOS has no install prompt a website can trigger, and Safari's toolbar
   keeps moving (older iPhones, top/bottom tabs, newer "..." menu), so the
   home-card button opens a visual walkthrough tailored to the browser.
   Android's real beforeinstallprompt above always wins when available. */
function detectInstallContext(ua = navigator.userAgent, maxTouchPoints = navigator.maxTouchPoints || 0) {
  const s = String(ua || '');
  const isiOS = /iPhone|iPad|iPod/i.test(s) || (/Macintosh/i.test(s) && maxTouchPoints > 1);
  const versionMatch = s.match(/(?:CPU (?:iPhone )?OS|iPhone OS|OS) (\d+)[_.](\d+)/i)
    || s.match(/(?:CPU (?:iPhone )?OS|iPhone OS|OS) (\d+)/i)
    || s.match(/Version\/(\d+)(?:\.(\d+))?/i);
  const iosVersion = isiOS && versionMatch ? Number(versionMatch[1]) : null;
  const iosVersionLabel = iosVersion
    ? (versionMatch[2] && Number(versionMatch[2]) ? `${iosVersion}.${Number(versionMatch[2])}` : String(iosVersion))
    : null;

  if (!isiOS) {
    const browser = /SamsungBrowser/i.test(s) ? 'samsung'
      : /EdgA?\/|Edg\//i.test(s) ? 'edge'
      : /OPR\/|Opera/i.test(s) ? 'opera'
      : /Firefox\/|FxiOS/i.test(s) ? 'firefox'
      : /Chrome\/|Chromium\//i.test(s) ? 'chrome'
      : /Safari\//i.test(s) ? 'safari' : 'other';
    if (/Android/i.test(s)) {
      /* Only name a model the UA actually gives us. Chrome's reduced UA
         says "Android 10; K" on almost everything — K is a placeholder and
         that 10 is frozen, so neither is shown. */
      const m = s.match(/Android (\d+)(?:\.\d+)?;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?[;)]/i);
      let model = m ? m[2].trim() : '';
      if (/^(K|Mobile|wv|en[-_].*)$/i.test(model)) model = '';
      return { platform: 'android', browser, iosVersion: null, iosVersionLabel: null,
        device: 'Android phone', model: model || null,
        androidVersion: model && m ? m[1] : null };
    }
    const device = /CrOS/i.test(s) ? 'Chromebook'
      : /Windows/i.test(s) ? 'Windows computer'
      : /Macintosh|Mac OS X/i.test(s) ? 'Mac'
      : /Linux/i.test(s) ? 'Linux computer' : null;
    return { platform: 'other', browser, iosVersion: null, iosVersionLabel: null, device, model: null };
  }

  /* Apple does not put the exact model (iPhone 11 vs 15) in the Safari UA,
     and screen size cannot tell them apart reliably — so we name what we
     truly know: iPhone/iPad, the iOS version, and the browser. */
  const device = /iPad/i.test(s) || /Macintosh/i.test(s) ? 'iPad'
    : /iPod/i.test(s) ? 'iPod' : 'iPhone';
  const base = { platform: 'ios', iosVersion, iosVersionLabel, device, model: null };
  const known = [
    ['chrome', /CriOS/i], ['firefox', /FxiOS/i], ['edge', /EdgiOS/i],
    ['opera', /OPiOS|OPT\//i], ['duckduckgo', /DuckDuckGo/i],
    ['brave', /Brave/i], ['yandex', /YaBrowser/i],
  ].find(([, re]) => re.test(s));
  const inAppToken = /\b(FBAN|FBAV|FB_IAB|Instagram|MicroMessenger|WhatsApp|Snapchat|TikTok|musical_ly|Twitter|GSA)\b|Line\//i.test(s);
  if (inAppToken) return { ...base, browser: 'inapp' };
  if (known) return { ...base, browser: known[0] };
  // A real Safari UA carries both Version/ and Safari/. A bare WKWebView
  // inside another app usually drops one or both.
  if (!/Safari\//i.test(s) || !/Version\//i.test(s)) return { ...base, browser: 'inapp' };
  return { ...base, browser: 'safari' };
}

const INSTALL_BROWSER_NAMES = {
  safari: 'Safari', chrome: 'Chrome', firefox: 'Firefox', edge: 'Edge',
  opera: 'Opera', duckduckgo: 'DuckDuckGo', brave: 'Brave', yandex: 'Yandex',
  samsung: 'Samsung Internet',
};

/* Larry, Dec 10, 2026: nobody should have to pick their device. The modal
   says what we detected, then shows only that device's steps. */
function installDetectedLabel(ctx) {
  const browserName = INSTALL_BROWSER_NAMES[ctx.browser];
  if (ctx.platform === 'ios') {
    const os = ctx.device === 'iPad' ? 'iPadOS' : 'iOS';
    const version = ctx.iosVersionLabel ? ` with ${os} ${ctx.iosVersionLabel}` : '';
    const where = ctx.browser === 'inapp' ? " in another app's built-in browser"
      : browserName ? ` in ${browserName}` : '';
    return `You're on an ${ctx.device}${version}${where} — here are your steps.`;
  }
  if (ctx.platform === 'android') {
    const model = ctx.model ? ` (${ctx.model})` : '';
    const version = ctx.androidVersion ? ` with Android ${ctx.androidVersion}` : '';
    const where = browserName ? ` in ${browserName}` : '';
    return `You're on an Android phone${model}${version}${where} — here are your steps.`;
  }
  if (ctx.device) {
    const article = /^[aeiou]/i.test(ctx.device) ? 'an' : 'a';
    const where = browserName ? ` in ${browserName}` : '';
    return `You're on ${article} ${ctx.device}${where} — here are your steps.`;
  }
  return 'Here are the steps for this device.';
}

const INSTALL_ICONS = {
  share: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7.5 7.5 12 3l4.5 4.5M6 10H4v11h16V10h-2"/></svg>',
  more: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v8M8 12h8"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
  compass: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none"/><path d="m15.5 8.5-2 5-5 2 2-5z"/></svg>',
  add: '<span class="install-add-pill">Add</span>',
};

function installWalkthroughFor(ctx) {
  if (ctx.platform === 'ios' && ctx.browser === 'inapp') {
    return {
      intro: 'First, open PPI in Safari. This app\'s built-in browser may not let you add it to your home screen.',
      copy: true,
      steps: [
        { icons: ['copy'], text: 'Copy the link.' },
        { icons: ['compass'], text: 'Open Safari and paste it in the address bar.' },
        { icons: ['plus'], text: 'Then tap the home-screen button on your PPI card again.' },
      ],
      trouble: '',
    };
  }
  if (ctx.platform === 'ios') {
    let first;
    let icons = ['share', 'more'];
    if (ctx.browser === 'chrome') {
      first = 'Tap Share on the right side of the address bar — the square with an arrow pointing up.';
      icons = ['share'];
    } else if (ctx.browser !== 'safari') {
      first = 'Tap Share — the square with an arrow pointing up. Don\'t see it? Open your browser\'s menu and look for Share.';
      icons = ['share', 'menu'];
    } else if (ctx.iosVersion >= 26) {
      first = 'Tap the three dots next to the address bar, then tap Share — the square with an arrow pointing up. See Share already? Just tap it.';
      icons = ['more', 'share'];
    } else {
      first = 'Tap Share — the square with an arrow pointing up. Don\'t see it? Tap the three dots next to the address bar, then tap Share.';
    }
    return {
      intro: 'Apple makes us do this the old-fashioned way, but it takes about 10 seconds.',
      copy: false,
      steps: [
        { icons, text: first },
        { icons: ['plus'], text: 'Scroll down and tap Add to Home Screen.', mockRow: 'Add to Home Screen' },
        { icons: ['add'], text: 'Tap Add. If your iPhone shows Open as Web App, leave it on.' },
      ],
      trouble: 'Don\'t see Add to Home Screen? Scroll to the very bottom, tap Edit Actions, and add it.',
    };
  }
  return {
    intro: 'It takes about 10 seconds.',
    copy: false,
    steps: [
      { icons: ['menu'], text: 'Tap your browser\'s menu.' },
      { icons: ['plus'], text: 'Tap Add to Home screen or Install app.' },
      { icons: ['add'], text: 'Tap Add or Install.' },
    ],
    trouble: '',
  };
}

function openInstallWalkthrough(ctx) {
  const supplied = !!ctx;
  if (!ctx) ctx = detectInstallContext();
  const guide = installWalkthroughFor(ctx);
  $('install-detected').textContent = installDetectedLabel(ctx);
  /* Android Chrome's reduced UA hides the model; UA Client Hints may give
     the real one. Only ever fills in a model the browser itself reports. */
  if (!supplied && ctx.platform === 'android' && !ctx.model
      && navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(['model']).then((h) => {
      if (h && h.model) { ctx.model = h.model; $('install-detected').textContent = installDetectedLabel(ctx); }
    }).catch(() => {});
  }
  $('install-intro').textContent = guide.intro;
  $('install-copy-wrap').classList.toggle('hidden', !guide.copy);
  $('install-copy-status').textContent = '';
  const list = $('install-steps');
  list.textContent = '';
  guide.steps.forEach((step, i) => {
    const li = document.createElement('li');
    li.className = 'install-step';
    const num = document.createElement('span');
    num.className = 'install-num'; num.textContent = String(i + 1);
    const icons = document.createElement('span');
    icons.className = 'install-icons';
    icons.innerHTML = step.icons.map(n => `<span class="install-icon">${INSTALL_ICONS[n]}</span>`).join('');
    const body = document.createElement('span');
    body.className = 'install-step-text'; body.textContent = step.text;
    if (step.mockRow) {
      const row = document.createElement('span');
      row.className = 'install-mock-row';
      row.innerHTML = `<span class="install-mock-icon">${INSTALL_ICONS.plus}</span>`;
      row.append(document.createTextNode(step.mockRow));
      body.append(row);
    }
    li.append(num, icons, body);
    list.append(li);
  });
  const trouble = $('install-trouble');
  trouble.textContent = guide.trouble;
  trouble.classList.toggle('hidden', !guide.trouble);
  $('install-modal').classList.remove('hidden');
  document.querySelector('.install-card').scrollTop = 0;
  $('btn-install-done').focus({ preventScroll: true });
}
function closeInstallWalkthrough() { $('install-modal').classList.add('hidden'); }

async function copyPpiLink() {
  const url = `${location.origin}/`;
  const status = $('install-copy-status');
  try {
    await navigator.clipboard.writeText(url);
    status.textContent = 'Link copied. Now open Safari.';
    return;
  } catch { /* older / in-app browsers: fall through to the textarea trick */ }
  const ta = document.createElement('textarea');
  ta.value = url; ta.setAttribute('readonly', '');
  ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.append(ta); ta.select(); ta.setSelectionRange(0, url.length);
  let copied = false;
  try { copied = document.execCommand('copy'); } catch {}
  ta.remove();
  status.textContent = copied ? 'Link copied. Now open Safari.' : `Copy this link: ${url}`;
}

const DISCLAIMER_SHORT = 'PPI is the rating system built for pickup pickleball — games logged here never affect any other rating.';

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || 'Something went wrong. Try again.'); e.data = data; e.status = res.status; throw e; }
  return data;
}

function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._h);
  toast._h = setTimeout(() => t.classList.add('hidden'), ms);
}

function initials(name) {
  return name.trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
}
function fmt(n) { return Number(n).toFixed(2); }
function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
function ratingDateText(p) {
  if (!p || !p.ratingEnteredAt) return '';
  return `${p.ratingEntryType === 'rebaseline' ? 'Recalibrated' : 'Entered'} ${fmtDate(p.ratingEnteredAt)}`;
}
function trendHtml(v) {
  if (v > 0.0005) return `<span class="up">▲ +${fmt(v)}</span>`;
  if (v < -0.0005) return `<span class="down">▼ ${fmt(v)}</span>`;
  return `<span class="flat">→ 0.00</span>`;
}
function avatarHtml(p, cls = '') {
  if (p.photo) return `<img class="${cls}" src="${p.photo}" alt="${p.firstName}">`;
  return `<div class="tile-initials ${cls}">${initials(p.name)}</div>`;
}

/* ---- Pickle Ninja belts: a games-logged badge, NOT a reliability score.
   The ninja face in the card's top-right corner wears a headband in the
   player's belt color; the belt is earned purely by counted games logged.
   (Larry's pick, Dec 9, 2026: the N1 hooded-ninja face, face alone; the
   percentage ring idea was rejected.) ---- */
const BELTS = [
  { name: 'White Belt', color: '#f5f5f5', trim: '#b5b5b5', at: 0 },
  { name: 'Yellow Belt', color: '#f2c230', trim: '#b8912a', at: 10 },
  { name: 'Orange Belt', color: '#ef7d1a', trim: '#b85a0e', at: 30 },
  { name: 'Green Belt', color: '#2e9e5b', trim: '#1e6e3e', at: 50 },
  { name: 'Blue Belt', color: '#2470c2', trim: '#174e86', at: 100 },
  { name: 'Brown Belt', color: '#7a4a21', trim: '#54300f', at: 175 },
  { name: 'Black Belt', color: '#1c1c1e', trim: '#d4af37', at: 250 },
  { name: 'Red Belt', color: '#d42a2a', trim: '#8f1d1d', at: 500 },
];
function beltFor(games) {
  let b = BELTS[0];
  for (const t of BELTS) if (games >= t.at) b = t;
  return b;
}
function nextBelt(games) {
  for (const t of BELTS) if (games < t.at) return t;
  return null;
}
function ninjaSvg(belt, size) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="21" fill="#2b2b30"/><ellipse cx="24" cy="27" rx="14" ry="10.5" fill="#f0c297"/><rect x="9" y="13" width="30" height="7" rx="3" fill="${belt.color}" stroke="${belt.trim}"/><path d="M39 15 L47 11 L45 19 L39 19 Z" fill="${belt.color}" stroke="${belt.trim}"/><ellipse cx="18.5" cy="26" rx="2.2" ry="2.8" fill="#222"/><ellipse cx="29.5" cy="26" rx="2.2" ry="2.8" fill="#222"/></svg>`;
}
function beltBadgeHtml(p) {
  const b = beltFor(p.gamesPlayed);
  // No games count under the ninja (Larry, Dec 11, 2026): the W–L line
  // on the card already shows games played.
  return `${ninjaSvg(b, 58)}<div class="belt-name">${b.name.toUpperCase()}</div>`;
}
function beltMiniHtml(p) {
  const b = beltFor(p.gamesPlayed);
  return `<div class="belt-mini" title="${b.name} — ${p.gamesPlayed} games logged">${ninjaSvg(b, 26)}</div>`;
}
/* Tapping the ninja badge on a player card jumps straight to the belt
   ladder in the explainer (Larry's ask, Dec 9, 2026). */
function openBelts() {
  switchView('explainer');
  requestAnimationFrame(() => {
    const el = $('belts-heading');
    if (el) el.scrollIntoView({ block: 'start' });
  });
}
let selectedCrewId = Number(localStorage.getItem('ppbr_crew_id')) || null;
function currentCrew() { return myCrews.find(c => c.id === selectedCrewId) || myCrews[0] || null; }
async function selectCrew(id) {
  selectedCrewId = id;
  localStorage.setItem('ppbr_crew_id', String(id));
  await refreshAll();
}

/* Crews tab, two screens (Larry, Dec 11, 2026): the tab itself is just
   the menu — your seshes, your crews, and how to add either one — and
   tapping one opens that crew's own page with a back button to the
   menu. No more toggling a crew and hunting for what changed far below. */
function renderCrewScreen() {
  const crew = currentCrew();
  if (crewScreen === 'detail' && (!crew || !crewDetail || crewDetail.crew.id !== crew.id)) crewScreen = 'menu';
  $('crew-menu').classList.toggle('hidden', crewScreen !== 'menu');
  $('crew-detail').classList.toggle('hidden', crewScreen !== 'detail');
}

async function openCrewDetail(id) {
  crewAdminOpen = false; // Admin is collapsed every time a page opens
  setRosterOpen(false); // ...and so is the roster
  await selectCrew(id);
  if (!currentCrew() || currentCrew().id !== id) { crewScreen = 'menu'; renderCrewScreen(); return false; }
  crewScreen = 'detail';
  renderCrewScreen();
  window.scrollTo({ top: 0 });
  return true;
}

function backToCrewMenu() {
  crewScreen = 'menu';
  renderCrewScreen();
  window.scrollTo({ top: 0 });
  refreshMyCrews(); // counts/status fresh on the way back
}

/* ================= INIT ================= */

async function init() {
  const m = location.pathname.match(/^\/join\/(.+)$/);
  if (m) pendingJoinCode = decodeURIComponent(m[1]).trim().toUpperCase();
  generalSignup = location.pathname.replace(/\/+$/, '') === '/join';
  // Scheduled-sesh invite link: /sesh/:token. Preview only — opening a
  // link NEVER joins anyone; they tap "I'm in" themselves.
  const sm = location.pathname.match(/^\/sesh\/([^/]+)\/?$/);
  const sessionToken = sm ? decodeURIComponent(sm[1]).trim() : null;

  if (store.meId) {
    try {
      const data = await api(`/api/players/${store.meId}`);
      me = data.player; myCrews = data.crews; myCurrentSeshes = data.currentSeshes || [];
    } catch { store.meId = null; }
  }
  if (me) {
    if (pendingJoinCode) { await joinCrew(pendingJoinCode, true); pendingJoinCode = null; }
    await showApp({ skipPendingSession: true });
    if (sessionToken) await openSession(sessionToken);
  } else if (sessionToken) {
    // No card on this phone: show the live preview first. Remember the
    // token so creating / reclaiming a card brings them right back here
    // (still without auto-joining).
    localStorage.setItem('ppbr_pending_sesh', sessionToken);
    $('tabbar').classList.add('hidden');
    await openSession(sessionToken);
  } else {
    showOnboarding();
  }
  wireEvents();
}

function showOnboarding() {
  switchView('onboard');
  $('tabbar').classList.add('hidden');
  if (pendingJoinCode) {
    $('join-banner').classList.remove('hidden');
    $('join-banner-text').textContent =
      `Create your player card below and you'll be added to the crew instantly — no approval needed. (${DISCLAIMER_SHORT})`;
    $('ob-code').value = pendingJoinCode;
    // Invite-link arrivals are new players: put "create a card" ahead of "Welcome back".
    const createCard = $('ob-create').closest('.card');
    const welcomeCard = document.querySelector('.card.welcome');
    if (createCard && welcomeCard) welcomeCard.parentNode.insertBefore(createCard, welcomeCard);
  } else if (localStorage.getItem('ppbr_pending_sesh')) {
    // Came from a sesh invite and tapped "I'm in" without a card: create
    // one (or get it back under Welcome back), then we return them to the
    // sesh preview to tap "I'm in" for real — never auto-joined.
    $('join-banner').classList.remove('hidden');
    $('join-banner-text').textContent =
      `You need a player card to say I'm in or I'm out. Create one below — or open yours under Welcome back — and we'll bring you right back to the sesh. (${DISCLAIMER_SHORT})`;
    const createCard = $('ob-create').closest('.card');
    const welcomeCard = document.querySelector('.card.welcome');
    if (createCard && welcomeCard) welcomeCard.parentNode.insertBefore(createCard, welcomeCard);
  } else if (generalSignup) {
    // General sign-up link (/join, no crew code): create a card, join the
    // app — no crew attached. Crews come later (a code, your own crew, or
    // someone adds you from the Players tab).
    $('join-banner').classList.remove('hidden');
    $('join-banner-text').textContent =
      `Create your player card below to join PPI — no crew needed to sign up. You can join a crew later with a crew code, start your own, or get added by a crew member. (${DISCLAIMER_SHORT})`;
    const createCard = $('ob-create').closest('.card');
    const welcomeCard = document.querySelector('.card.welcome');
    if (createCard && welcomeCard) welcomeCard.parentNode.insertBefore(createCard, welcomeCard);
  }
}

async function showApp(opts = {}) {
  $('view-onboard').classList.add('hidden');
  $('tabbar').classList.remove('hidden');
  await refreshAll();
  // Just created / reclaimed a card from a sesh invite? Back to that
  // sesh's live preview (they still tap "I'm in" themselves).
  const pending = opts.skipPendingSession ? null : localStorage.getItem('ppbr_pending_sesh');
  if (pending) {
    localStorage.removeItem('ppbr_pending_sesh');
    if (await openSession(pending)) return;
  }
  // Just joined a crew by invite link or code? Land on that crew's page.
  if (joinedCrewId && currentCrew() && currentCrew().id === joinedCrewId) {
    joinedCrewId = null;
    crewScreen = 'detail';
    switchView('crew', { keepCrewScreen: true });
    return;
  }
  joinedCrewId = null;
  switchView('home');
}

async function refreshAll() {
  if (!me) return;
  const data = await api(`/api/players/${me.id}`);
  me = data.player; myCrews = data.crews; myCurrentSeshes = data.currentSeshes || []; mySeshSessions = data.seshSessions || [];
  const crew = currentCrew();
  if (crew) {
    crewDetail = await api(`/api/crews/${crew.id}?playerId=${me.id}`);
  } else {
    crewDetail = null;
  }
  const g = await api(`/api/players/${me.id}/games`);
  myGames = g.games;
  const h = await api(`/api/players/${me.id}/history`);
  myHistory = h.history;
  await loadMySessions(); // tolerates failure — calendar just stays as it was
  renderHome(); renderLog(); renderCrew();
  loadAnnouncement();
}

/* A scheduled sesh goes live by itself one hour before it begins, so
   the crew list cached when the app opened can be behind the clock.
   Opening Log game or Crew re-reads it (the server sweeps auto-starts
   first), so the live sesh is right there with nobody tapping Start
   and no app restart. The picker only re-renders while it is showing,
   never under somebody's picks. */
async function refreshMyCrews() {
  if (!me) return;
  try {
    const data = await api(`/api/players/${me.id}`);
    me = data.player; myCrews = data.crews; myCurrentSeshes = data.currentSeshes || []; mySeshSessions = data.seshSessions || [];
    if (!logContext) renderLog();
    renderMyCrews();
    renderCrewScreen();
  } catch { /* keep the list we have — the tabs must never break on this */ }
}

/* ============ ANNOUNCEMENT BANNER + FEEDBACK (Larry, Dec 9, 2026) ============
 * The banner sits at the top of Home. The server rotates the message
 * every 3 days; dismissing rests THAT message for 4 days, and the next
 * rotation (new id) shows right away. */
let currentAnnouncement = null;

async function loadAnnouncement() {
  try {
    const r = await api('/api/announcement');
    currentAnnouncement = r.announcement;
  } catch { currentAnnouncement = null; }
  renderAnnouncement();
}

function renderAnnouncement() {
  const card = $('announce-card');
  if (!card) return;
  if (!currentAnnouncement) { card.classList.add('hidden'); return; }
  let dismissed = null;
  try { dismissed = JSON.parse(localStorage.getItem('ppbr_announce_dismissed') || 'null'); } catch {}
  if (dismissed && String(dismissed.id) === String(currentAnnouncement.id) &&
      Date.now() - dismissed.ts < 4 * 86400000) {
    card.classList.add('hidden');
    return;
  }
  $('announce-text').textContent = currentAnnouncement.text;
  card.classList.remove('hidden');
}

function clearFeedbackForm() {
  $('fb-message').value = '';
  $('fb-name').value = '';
  $('fb-msg').textContent = '';
}

async function sendFeedback() {
  const message = $('fb-message').value.trim();
  if (!message) { $('fb-msg').textContent = 'Write a little something first.'; return; }
  const sendButton = $('btn-feedback-send');
  sendButton.disabled = true;
  try {
    await api('/api/feedback', {
      method: 'POST',
      body: { playerId: me.id, name: $('fb-name').value.trim(), message },
    });
    clearFeedbackForm();
    $('feedback-modal').classList.remove('hidden');
  } catch (e) {
    $('fb-msg').textContent = (e && e.message) || 'Could not send — try again.';
  } finally {
    sendButton.disabled = false;
  }
}

/* ================= VIEWS ================= */

function switchView(name, opts = {}) {
  if (name !== 'session') {
    stopSessionPolling(); // live-spots polling runs only while a sesh is open
    if (/^\/sesh\//.test(location.pathname)) history.replaceState(null, '', '/');
  }
  for (const v of ['onboard', 'home', 'log', 'crew', 'players', 'player', 'explainer', 'why', 'feedback', 'plan', 'session']) {
    $(`view-${v}`).classList.toggle('hidden', v !== name);
  }
  if (name === 'home' && me) loadMySessions().then(renderUpcoming); // fresh Upcoming every time Home opens — a sesh cancelled/ended elsewhere is gone, no restart needed
  if (name === 'players') renderDirectory();
  if (name === 'log') { logContext = null; renderLog(); refreshMyCrews(); } // opening the Log flow always starts at the picker, crews fresh
  if (name === 'crew' && !opts.keepCrewScreen) crewScreen = 'menu'; // the Crews tab always opens on the menu
  if (name === 'crew') renderCrewScreen();
  if (name === 'crew') refreshMyCrews(); // a sesh that went live by itself is listed
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === name));
  window.scrollTo({ top: 0 });
}

/* ================= HOME ================= */

/* Crews Reppin (Larry, Dec 11, 2026): up to three regular crews on
   the card, right under the Joined date. Nobody repped, no line. */
function renderReppin(el, p) {
  const crews = ((p && p.reppedCrews) || []).slice(0, 3);
  el.classList.toggle('hidden', !crews.length);
  // Plain small text, dot-separated — no bubbles, not linked (Larry,
  // Dec 11, 2026). textContent keeps crew names safely unescaped-as-text.
  el.textContent = crews.length
    ? `Crews Reppin: ${crews.map(c => c.name).join(' · ')}`
    : '';
}

function renderHome() {
  if (!me) return;
  const av = $('my-avatar');
  av.innerHTML = me.photo
    ? `<img src="${me.photo}" alt="Your photo">`
    : `<span class="initials">${initials(me.name)}</span>`;
  $('my-name').textContent = me.name;
  $('my-meta').textContent = `Joined ${fmtDate(me.createdAt)}`;
  renderReppin($('my-reppin'), me);
  $('my-belt').innerHTML = beltBadgeHtml(me);
  const nb = nextBelt(me.gamesPlayed);
  $('my-next-belt').innerHTML = nb
    ? `Next belt: <strong>${nb.name}</strong> at ${nb.at} games — ${nb.at - me.gamesPlayed} to go. The headband changes color when you level up.`
    : `<strong>Red Belt Grandmaster</strong> — you are the Sho'nuff of this crew. There is no next belt.`;
  $('my-ppbr').textContent = fmt(me.ppbr);
  $('my-dupr').textContent = fmt(me.officialDupr);
  $('my-rating-date').textContent = ratingDateText(me);
  $('trend7').innerHTML = trendHtml(me.trend7);
  $('trend14').innerHTML = trendHtml(me.trend14);
  if (me.stats) {
    const s = me.stats;
    $('stat-record').textContent = s.games ? `${s.wins}–${s.losses}` : '—';
    $('stat-winpct').textContent = s.games ? s.winPct.toFixed(3).replace(/^0(?=\.)/, '') : '—';
    $('stat-streak').textContent = s.streak ? `${s.streak.type}${s.streak.count}` : '—';
    $('stat-diff').textContent = s.games ? `${s.avgPointDiff > 0 ? '+' : ''}${s.avgPointDiff.toFixed(1)}` : '—';
    $('stat-dogs').textContent = s.games ? s.underdogWins : '—';
    $('stat-pickles').textContent = s.games ? `${s.picklesDealt}–${s.picklesEaten}` : '—';
    const bp = s.bestPartner;
    if (bp && bp.wins > 0) {
      $('stat-partner').innerHTML = `Best partner: <strong>${bp.name}</strong> — ${bp.wins}–${bp.games - bp.wins} together`;
      $('stat-partner-row').classList.remove('hidden');
    } else {
      $('stat-partner-row').classList.add('hidden');
    }
  }
  renderUpcoming();
  renderGames();
  renderGraph();
}

function timeLeft(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'veto window closed';
  const h = Math.floor(ms / 3600000), m = Math.round((ms % 3600000) / 60000);
  return `${h}h ${m}m left to veto`;
}

function undoLeft(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return '';
  const h = Math.floor(ms / 3600000), m = Math.round((ms % 3600000) / 60000);
  return ` • you have ${h}h ${m}m left to undo this veto`;
}

function renderGames() {
  const wrap = $('my-games');
  if (!myGames.length) {
    wrap.innerHTML = '<p class="muted">No games yet. Log your first one on the Log game tab.</p>';
    return;
  }
  wrap.innerHTML = '';
  for (const g of myGames) {
    const div = document.createElement('div');
    div.className = 'game-row';
    const delta = g.myDelta !== null && g.status === 'counted'
      ? ` • <span class="${g.myDelta >= 0 ? 'up' : 'down'}">${g.myDelta >= 0 ? '+' : ''}${fmt(g.myDelta)} PPI</span>`
      : '';
    div.innerHTML = `
      <div class="game-teams">${g.teamA.join(' & ')} <span class="muted">vs</span> ${g.teamB.join(' & ')} — ${g.scoreA}–${g.scoreB}
        <span class="badge ${g.status}">${g.status === 'counted' ? 'Counts' : 'Voided'}</span></div>
      <div class="game-meta">${new Date(g.createdAt).toLocaleString()}${delta}
        ${g.status === 'voided' ? ` • Voided by ${g.voidedByName || 'a player'} — ratings reversed${g.canUnveto ? undoLeft(g.unvetoExpiresAt) : ''}` : ` • ${timeLeft(g.vetoExpiresAt)}`}</div>`;
    if (g.canVeto) {
      const b = document.createElement('button');
      b.className = 'btn veto-btn';
      b.textContent = "Don't count this game (veto)";
      b.onclick = () => vetoGame(g.id);
      div.appendChild(b);
    }
    if (g.canUnveto) {
      const b = document.createElement('button');
      b.className = 'btn';
      b.textContent = '↩ Undo my veto';
      b.onclick = () => unvetoGame(g.id);
      div.appendChild(b);
    }
    wrap.appendChild(div);
  }
}

/* Veto asks first (quick Yes/No modal) — the veto endpoint is only called
   after Yes. Undo-veto deliberately has NO such modal step added. */
let pendingVetoId = null;
function vetoGame(gameId) {
  pendingVetoId = gameId;
  $('veto-modal').classList.remove('hidden');
}

async function doVeto() {
  const gameId = pendingVetoId;
  pendingVetoId = null;
  $('veto-modal').classList.add('hidden');
  if (!gameId) return;
  try {
    await api(`/api/games/${gameId}/veto`, { method: 'POST', body: { playerId: me.id } });
    toast('Game voided — ratings reversed for all four players.');
    await refreshAll();
  } catch (e) { toast(e.message); }
}

async function unvetoGame(gameId) {
  if (!confirm("Undo your veto? The game will count again and the rating changes will be restored for all four players.")) return;
  try {
    await api(`/api/games/${gameId}/unveto`, { method: 'POST', body: { playerId: me.id } });
    toast('Veto undone — the game counts again.');
    await refreshAll();
  } catch (e) { toast(e.message); }
}

/* ================= GRAPH ================= */

function dayKey(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function graphPoints() {
  // Returns [{label, value, detail, games?, net?}] depending on graphMode.
  if (graphMode === 'match') {
    return myHistory.map((r, i) => ({
      label: new Date(r.createdAt).toLocaleDateString(),
      value: r.ppbrAfter,
      detail: `${new Date(r.createdAt).toLocaleString()} — PPI ${fmt(r.ppbrAfter)}` +
        (r.ppbrBefore !== null ? ` (${r.ppbrAfter - r.ppbrBefore >= 0 ? '+' : ''}${fmt(r.ppbrAfter - r.ppbrBefore)})` : ' (baseline)') +
        (r.note ? ` • ${r.note}` : ''),
    }));
  }
  // Day by day: one point per day played, PPI at end of that day.
  const days = new Map();
  for (const r of myHistory) {
    const k = dayKey(r.createdAt);
    if (!days.has(k)) days.set(k, { rows: [], start: r.ppbrBefore, end: r.ppbrAfter, games: 0 });
    const d = days.get(k);
    d.rows.push(r);
    if (d.start === null || d.start === undefined) d.start = r.ppbrBefore;
    d.end = r.ppbrAfter;
    if (r.type === 'game') d.games += 1;
  }
  const out = [];
  let prevEnd = null;
  for (const [k, d] of days) {
    const start = (d.start !== null && d.start !== undefined) ? d.start : (prevEnd !== null ? prevEnd : d.end);
    const net = d.end - start;
    out.push({
      label: new Date(k + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
      value: d.end, games: d.games, start, net,
      detail: `${new Date(k + 'T12:00:00').toLocaleDateString()} — ended the day at ${fmt(d.end)} (started ${fmt(start)}, net ${net >= 0 ? '+' : ''}${fmt(net)}, ${d.games} game${d.games === 1 ? '' : 's'})`,
    });
    prevEnd = d.end;
  }
  return out;
}

function renderGraph() {
  $('graph-day').classList.toggle('active', graphMode === 'day');
  $('graph-match').classList.toggle('active', graphMode === 'match');
  const wrap = $('graph-wrap');
  const list = $('day-list');
  const pts = graphPoints();
  if (!pts.length) {
    wrap.innerHTML = '<p class="muted">Your line graph will appear here once you log games.</p>';
    list.innerHTML = '';
    return;
  }
  const W = 520, H = 190, PAD = 28;
  const vals = pts.map(p => p.value).concat([me.baselinePpbr]);
  let min = Math.min(...vals), max = Math.max(...vals);
  if (max - min < 0.1) { max += 0.05; min -= 0.05; }
  const x = (i) => pts.length === 1 ? W / 2 : PAD + (i * (W - 2 * PAD)) / (pts.length - 1);
  const y = (v) => H - PAD - ((v - min) / (max - min)) * (H - 2 * PAD);
  const line = pts.map((p, i) => `${x(i)},${y(p.value)}`).join(' ');
  const baseY = y(me.baselinePpbr);
  wrap.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="PPI history graph">
      <line x1="${PAD}" y1="${baseY}" x2="${W - PAD}" y2="${baseY}" stroke="#b9c8be" stroke-dasharray="5 5"/>
      <text x="${W - PAD}" y="${baseY - 5}" text-anchor="end" font-size="11" fill="#5c6f63">baseline ${fmt(me.baselinePpbr)}</text>
      <polyline points="${line}" fill="none" stroke="#1d9e57" stroke-width="3" stroke-linejoin="round"/>
      ${pts.map((p, i) => `<circle class="gpoint" data-i="${i}" cx="${x(i)}" cy="${y(p.value)}" r="7" fill="#14703d" stroke="#fff" stroke-width="2"/>`).join('')}
      <text x="${PAD}" y="14" font-size="11" fill="#5c6f63">${fmt(max)}</text>
      <text x="${PAD}" y="${H - 6}" font-size="11" fill="#5c6f63">${fmt(min)}</text>
    </svg>`;
  wrap.querySelectorAll('.gpoint').forEach(c => {
    c.addEventListener('click', () => { $('graph-detail').textContent = pts[Number(c.dataset.i)].detail; });
  });
  if (pts.length) $('graph-detail').textContent = pts[pts.length - 1].detail;
  // Per-day list (day view only)
  if (graphMode === 'day') {
    list.innerHTML = pts.map(p => `
      <div class="day-row"><span>${p.label} • ${p.games} game${p.games === 1 ? '' : 's'}</span>
      <span>${fmt(p.start)} → ${fmt(p.value)}</span>
      <span class="d-net ${p.net > 0.0005 ? 'up' : p.net < -0.0005 ? 'down' : 'flat'}">${p.net >= 0 ? '+' : ''}${fmt(p.net)}</span></div>`).join('');
  } else {
    list.innerHTML = '';
  }
}

/* ================= LOG GAME ================= */

function rosterOthers() {
  if (!crewDetail) return [];
  const q = ($('log-search').value || '').toLowerCase();
  return crewDetail.roster.filter(p => p.id !== me.id && p.name.toLowerCase().includes(q));
}

/* Tile labels: first name alone — unless two players in the crew share a
   first name, in which case the last name is spelled out letter by letter
   (starting with its first letter) until the labels differ: Chris Ho vs
   Chris Ha, never two identical "Chris H" tiles. */
let tileLabelMap = new Map();
function tileLabels(players) {
  const labels = new Map(players.map(p => [p.id, p.firstName]));
  const lastName = (p) => { const parts = p.name.trim().split(/\s+/); return parts.length > 1 ? parts[parts.length - 1] : ''; };
  const groups = new Map();
  for (const p of players) {
    const key = p.firstName.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const maxLen = Math.max(...group.map(p => lastName(p).length));
    if (!maxLen) continue;
    for (let n = 1; n <= maxLen; n++) {
      const ls = group.map(p => `${p.firstName} ${lastName(p).slice(0, n)}`);
      if (new Set(ls).size === group.length || n === maxLen) {
        group.forEach((p, i) => labels.set(p.id, ls[i]));
        break;
      }
    }
  }
  return labels;
}

function tileFor(p, role) {
  const b = document.createElement('button');
  b.className = 'tile';
  let badge = '';
  if (picks.partner === p.id) { b.classList.add('selected-partner'); badge = '<span class="badge role-partner">PARTNER</span>'; }
  if (picks.opps.includes(p.id)) { b.classList.add('selected-opp'); badge = `<span class="badge role-opp">OPPONENT ${picks.opps.indexOf(p.id) + 1}</span>`; }
  b.innerHTML = `${avatarHtml(p)}<div class="tile-name">${tileLabelMap.get(p.id) || p.firstName}</div><div class="tile-ppbr">PPI ${fmt(p.ppbr)}</div>${badge}`;
  b.onclick = () => pickPlayer(p.id, role);
  return b;
}

function pickPlayer(id, role) {
  if (role === 'partner') {
    if (picks.partner === id) picks.partner = null;
    else if (picks.opps.includes(id)) { toast('They\'re already picked as an opponent.'); return; }
    else picks.partner = id;
  } else {
    if (picks.opps.includes(id)) picks.opps = picks.opps.filter(x => x !== id);
    else if (picks.partner === id) { toast('They\'re already picked as your partner.'); return; }
    else if (picks.opps.length >= 2) { toast('You already have two opponents — tap one to remove them first.'); return; }
    else picks.opps.push(id);
  }
  renderLog();
}

function slotText() {
  const byId = (id) => crewDetail.roster.find(p => p.id === id);
  const ps = $('partner-slot'), os = $('opp-slot');
  if (picks.partner) {
    const p = byId(picks.partner);
    ps.innerHTML = `<strong>${p.name}</strong> — PPI ${fmt(p.ppbr)} <span class="badge role-partner">YOUR PARTNER</span>`;
  } else ps.textContent = 'No partner picked yet — tap a tile below.';
  if (picks.opps.length) {
    os.innerHTML = picks.opps.map(id => { const p = byId(id); return `<strong>${p.name}</strong> — PPI ${fmt(p.ppbr)}`; }).join(' & ') + ' <span class="badge role-opp">OPPONENTS</span>';
  } else os.textContent = 'No opponents picked yet — tap two tiles below.';
}

function renderLog() {
  const pickerCard = $('log-picker-card'), pickCard = $('log-pick-card'), scoreCard = $('log-score-card');
  if (!logContext) {
    // Picker step: choose where this game belongs before picking players.
    pickerCard.classList.remove('hidden');
    pickCard.classList.add('hidden');
    scoreCard.classList.add('hidden');
    const list = $('log-picker-list');
    if (liveSeshPicker && liveSeshPicker.length > 1) {
      list.innerHTML = '<p class="muted"><strong>You\'re in more than one live sesh.</strong> Which one are you logging?</p>' +
        liveSeshPicker.map(c => `
        <button class="crew-row" data-live-sesh-id="${c.id}">
          <span class="crew-row-name">⚡ ${esc(c.name)}</span>
          <span class="muted small">${esc([c.sourceCrewName || '', c.formatLabel || 'Open Play', '● LIVE'].filter(Boolean).join(' · '))}</span>
        </button>`).join('') +
        '<button class="btn" id="log-live-other" type="button">Log somewhere else</button>';
      list.querySelectorAll('[data-live-sesh-id]').forEach(b =>
        b.addEventListener('click', () => {
          const live = liveSeshPicker.find(c => c.id === Number(b.dataset.liveSeshId));
          liveSeshPicker = null;
          if (live) goToLiveSesh(live);
        }));
      $('log-live-other').addEventListener('click', () => { liveSeshPicker = null; renderLog(); });
      return;
    }
    // Only live seshes can take a game (Larry, Dec 10, 2026): over,
    // removed-from-my-page and expired seshes are out (the server also
    // excludes removed/expired and locks over seshes). Seshes first.
    const loggable = myCrews
      .filter(c => c.kind !== 'sesh' || c.seshStatus === 'live')
      .filter(c => !c.gameFormat || c.gameFormat === 'open_play') // format courts are assigned, never hand-logged
      .sort((a, b) => (a.kind === 'sesh' ? 0 : 1) - (b.kind === 'sesh' ? 0 : 1));
    if (!loggable.length) {
      list.innerHTML = '<p class="muted">You\'re not in any crews or live seshes yet — start one on the Crew tab, or log a quick game below.</p>';
    } else {
      list.innerHTML = loggable.map(c => `
        <button class="crew-row" data-log-crew-id="${c.id}">
          <span class="crew-row-name">${c.kind === 'sesh' ? '⚡' : '👥'} ${esc(c.name)}</span>
          <span class="muted small">${c.memberCount} player${c.memberCount === 1 ? '' : 's'}${c.kind === 'sesh' ? ' • live' : ''}</span>
        </button>`).join('');
      list.querySelectorAll('[data-log-crew-id]').forEach(b =>
        b.addEventListener('click', () => pickLogCrew(Number(b.dataset.logCrewId))));
    }
    return;
  }
  pickerCard.classList.add('hidden');
  pickCard.classList.remove('hidden');
  scoreCard.classList.remove('hidden');
  const isQuick = logContext.type === 'quick';
  $('log-context-name').textContent = isQuick
    ? '⚡ Quick game — no crew'
    : `${currentCrew() && currentCrew().kind === 'sesh' ? '⚡' : '👥'} Logging in: ${currentCrew() ? currentCrew().name : ''}`;
  $('log-crew-flow').classList.toggle('hidden', isQuick);
  $('log-quick-flow').classList.toggle('hidden', !isQuick);
  if (isQuick) { renderQuickFlow(); return; }
  const partnerTiles = $('partner-tiles'), oppTiles = $('opp-tiles');
  partnerTiles.innerHTML = ''; oppTiles.innerHTML = '';
  if (!crewDetail) {
    partnerTiles.innerHTML = '<p class="muted">Join a crew first (Crew tab) to log games.</p>';
    return;
  }
  slotText();
  tileLabelMap = tileLabels(crewDetail.roster);
  const others = rosterOthers();
  if (!others.length) {
    partnerTiles.innerHTML = '<p class="muted">No other players yet — quick-add someone below, or invite the crew from the Crew tab.</p>';
    return;
  }
  for (const p of others) {
    partnerTiles.appendChild(tileFor(p, 'partner'));
    oppTiles.appendChild(tileFor(p, 'opp'));
  }
}

async function pickLogCrew(id) {
  const crew = myCrews.find(c => c.id === id);
  if (crew && crew.kind === 'sesh' && crew.seshStatus !== 'live') { toast('That sesh is over — its breakdown is locked in. Pick another crew, or log a quick game.'); return; }
  logContext = { type: 'crew' };
  picks = { partner: null, opps: [] };
  await selectCrew(id); // sets the current crew (ppbr_crew_id) + refreshAll -> renderLog
  if (crewDetail && crewDetail.formatSesh) {
    logContext = null;
    toast('That sesh has assigned courts — open it on the Crew tab and enter your court’s score there.');
  }
  renderLog();
}

function pickLogQuick() {
  logContext = { type: 'quick' };
  qPicks = { partner: null, opps: [] };
  qKnown = new Map();
  qPartnerResults = []; qOppResults = [];
  const ps = $('qg-partner-search'), os = $('qg-opp-search');
  if (ps) ps.value = '';
  if (os) os.value = '';
  renderLog();
}

function backToLogPicker() {
  logContext = null;
  $('log-done').classList.add('hidden');
  $('log-error').classList.add('hidden');
  renderLog();
}

/* ---- Quick game: find players by searching the whole directory ---- */

function qTileFor(p, role, labels) {
  const b = document.createElement('button');
  b.className = 'tile';
  let badge = '';
  if (role === 'partner' && qPicks.partner === p.id) { b.classList.add('selected-partner'); badge = '<span class="badge role-partner">PARTNER</span>'; }
  if (role === 'opp' && qPicks.opps.includes(p.id)) { b.classList.add('selected-opp'); badge = `<span class="badge role-opp">OPPONENT ${qPicks.opps.indexOf(p.id) + 1}</span>`; }
  b.innerHTML = `${avatarHtml(p)}<div class="tile-name">${labels.get(p.id) || p.firstName}</div><div class="tile-ppbr">PPI ${fmt(p.ppbr)}</div>${badge}`;
  b.onclick = () => pickQuickPlayer(p.id, role);
  return b;
}

/* A picked player's tile, shown inside the green/red team box. The
 * partner and opponent slot tiles tap to unpick (same toggle as the
 * search-result tiles); your own tile is fixed — you're always in. */
function qSlotTile(p, kind, labels, oppIndex) {
  const b = document.createElement('button');
  b.className = 'tile';
  let badge = '';
  if (kind === 'you') { b.classList.add('selected-partner', 'static'); badge = '<span class="badge role-partner">YOU</span>'; }
  if (kind === 'partner') { b.classList.add('selected-partner'); badge = '<span class="badge role-partner">PARTNER</span>'; }
  if (kind === 'opp') { b.classList.add('selected-opp'); badge = `<span class="badge role-opp">OPPONENT ${oppIndex + 1}</span>`; }
  b.innerHTML = `${avatarHtml(p)}<div class="tile-name">${labels.get(p.id) || p.firstName}</div><div class="tile-ppbr">PPI ${fmt(p.ppbr)}</div>${badge}`;
  if (kind === 'partner') b.onclick = () => pickQuickPlayer(p.id, 'partner');
  if (kind === 'opp') b.onclick = () => pickQuickPlayer(p.id, 'opp');
  return b;
}

function pickQuickPlayer(id, role) {
  if (role === 'partner') {
    if (qPicks.partner === id) qPicks.partner = null;
    else if (qPicks.opps.includes(id)) { toast('They\'re already picked as an opponent.'); return; }
    else qPicks.partner = id;
  } else {
    if (qPicks.opps.includes(id)) qPicks.opps = qPicks.opps.filter(x => x !== id);
    else if (qPicks.partner === id) { toast('They\'re already picked as your partner.'); return; }
    else if (qPicks.opps.length >= 2) { toast('You already have two opponents — tap one to remove them first.'); return; }
    else qPicks.opps.push(id);
  }
  renderQuickFlow();
}

function renderQuickFlow() {
  const ps = $('qg-partner-slot'), os = $('qg-opp-slot');
  // Green box (Larry, Dec 9, 2026): your own tile always sits in the
  // first spot; your partner's tile lands right next to it once picked,
  // so the box shows your whole team as tiles.
  ps.innerHTML = '';
  const partnerP = qPicks.partner ? qKnown.get(qPicks.partner) : null;
  const teamLabels = tileLabels(partnerP ? [me, partnerP] : [me]);
  ps.appendChild(qSlotTile(me, 'you', teamLabels));
  if (partnerP) ps.appendChild(qSlotTile(partnerP, 'partner', teamLabels));
  else {
    const hint = document.createElement('span');
    hint.className = 'slot-hint muted';
    hint.textContent = 'Search below and tap your partner — their tile lands here, next to yours.';
    ps.appendChild(hint);
  }
  // Red box (Larry, Dec 9, 2026): a picked opponent's tile STAYS in the
  // box while you search for the second opponent — both tiles visible.
  os.innerHTML = '';
  const oppPs = qPicks.opps.map(id => qKnown.get(id)).filter(Boolean);
  const oppLabels = tileLabels(oppPs);
  oppPs.forEach((p, i) => os.appendChild(qSlotTile(p, 'opp', oppLabels, i)));
  if (oppPs.length < 2) {
    const hint = document.createElement('span');
    hint.className = 'slot-hint muted';
    hint.textContent = oppPs.length === 0
      ? 'Search below and tap two opponents — their tiles stay here.'
      : 'One more — search below for your second opponent.';
    os.appendChild(hint);
  }
  const renderInto = (boxId, results, role) => {
    const box = $(boxId);
    box.innerHTML = '';
    if (!results.length) return;
    // Same first-name disambiguation as the crew tiles (Chris Ho / Chris Ha).
    const labels = tileLabels(results);
    for (const p of results) box.appendChild(qTileFor(p, role, labels));
  };
  // Once someone is picked, their tile leaves the search results —
  // they're up in the team box now, no duplicate third tile (Larry,
  // Dec 9, 2026). The partner step is done once a partner is picked, so
  // its results clear entirely; unpick from the box tile and they return.
  renderInto('qg-partner-results', qPicks.partner ? [] : qPartnerResults, 'partner');
  renderInto('qg-opp-results', qPicks.opps.length >= 2 ? [] : qOppResults.filter(p => !qPicks.opps.includes(p.id)), 'opp');
}

async function runQuickSearch(role) {
  const input = $(role === 'partner' ? 'qg-partner-search' : 'qg-opp-search');
  const msg = $(role === 'partner' ? 'qg-partner-msg' : 'qg-opp-msg');
  const q = input.value.trim();
  if (!q) {
    if (role === 'partner') qPartnerResults = []; else qOppResults = [];
    msg.textContent = '';
    renderQuickFlow();
    return;
  }
  try {
    const d = await api(`/api/players/directory?by=${me.id}&q=${encodeURIComponent(q)}`);
    const results = (d.results || []).filter(p => p.id !== me.id);
    for (const p of results) qKnown.set(p.id, p);
    if (role === 'partner') qPartnerResults = results; else qOppResults = results;
    msg.textContent = results.length ? '' :
      `No PPI card found for "${q}" — they need a card first. They can sign up at ppbr.onrender.com/join, then search again.`;
  } catch (e) { msg.textContent = e.message; }
  renderQuickFlow();
}

/* ================= CREW ================= */

function joinUrl(code) { return `${location.origin}/join/${code}`; }

function rosterPlayer(id) { return ((crewDetail && crewDetail.roster) || []).find(p => p.id === id) || null; }
function whoHtml(id, name) {
  const p = rosterPlayer(id);
  const av = p ? avatarHtml(p) : avatarHtml({ name, photo: null, firstName: (name || '?').split(' ')[0] });
  return `<span class="who">${av}<span class="who-name">${name}</span></span>`;
}

function renderPickles() {
  const main = $('pickle-main');
  if (!main) return;
  const days = (crewDetail && crewDetail.dailyPickles) || [];
  const today = crewDetail && crewDetail.surgeToday;
  if (!days.length) {
    main.innerHTML = '<p class="muted">No pickles yet — the first 11–0 shutout lands here, winners and all.</p>';
    return;
  }
  const dayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const team = (arr) => arr.map(w => whoHtml(w.id, w.name)).join(' & ');
  const line = (g) => `<div class="pickle-line">${team(g.winners)} <span class="muted">pickled</span> ${team(g.losers)} <strong>— ${g.score}</strong></div>`;
  const top = days[0];
  const isToday = top.date === today;
  main.innerHTML = top.games.map(line).join('') +
    `<p class="muted small">${isToday ? 'Today' : dayLabel(top.date)}${isToday ? '' : ' • no pickles yet today'}</p>`;
}

function renderGherkins() {
  const main = $('gherkin-main');
  if (!main) return;
  const days = (crewDetail && crewDetail.dailyGherkins) || [];
  const today = crewDetail && crewDetail.surgeToday;
  if (!days.length) {
    main.innerHTML = '<p class="muted">No L.I.M.P. Pickle yet — nobody\'s lost a game. The first tough day crowns the first one.</p>';
    return;
  }
  const dayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const netTxt = (v) => `${v > 0 ? '+' : ''}${fmt(v)} PPI on the day`;
  const top = days[0];
  const isToday = top.date === today;
  main.innerHTML = `
    <div class="surge-winner"><span class="surge-name">${whoHtml(top.playerId, top.name)}</span><span class="gherkin-count">${top.losses} loss${top.losses === 1 ? '' : 'es'}</span></div>
    <p class="muted small">${isToday ? 'Today' : dayLabel(top.date)} • ${netTxt(top.net)}${isToday ? '' : ' • today\'s L.I.M.P. Pickle is still to be decided'}</p>`;
}

function renderSurge() {
  const main = $('surge-main');
  if (!main) return;
  const movers = (crewDetail && crewDetail.dailyMovers) || [];
  const today = crewDetail && crewDetail.surgeToday;
  if (!movers.length) {
    main.innerHTML = '<p class="muted">No P.I.M.P. yet — the first day of logged games crowns the first one.</p>';
    return;
  }
  const dayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const top = movers[0];
  const isToday = top.date === today;
  main.innerHTML = `
    <div class="surge-winner"><span class="surge-name">${whoHtml(top.playerId, top.name)}</span><span class="surge-net">+${fmt(top.net)}</span></div>
    <p class="muted small">${isToday ? 'Today' : dayLabel(top.date)} • ${top.games} game${top.games === 1 ? '' : 's'} played${isToday ? '' : ' • today\'s P.I.M.P. crown is still up for grabs'}</p>`;
}

function renderWinners() {
  const main = $('winner-main');
  if (!main) return;
  const days = (crewDetail && crewDetail.dailyWinners) || [];
  const today = crewDetail && crewDetail.surgeToday;
  if (!days.length) {
    main.innerHTML = '<p class="muted">No winner yet — no games played. The first day of games crowns the first Big Dill.</p>';
    return;
  }
  const dayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const netTxt = (v) => `${v > 0 ? '+' : ''}${fmt(v)} PPI on the day`;
  const top = days[0];
  const isToday = top.date === today;
  main.innerHTML = `
    <div class="surge-winner"><span class="surge-name">${whoHtml(top.playerId, top.name)}</span><span class="winner-count">${top.wins} win${top.wins === 1 ? '' : 's'}</span></div>
    <p class="muted small">${isToday ? 'Today' : dayLabel(top.date)} • ${netTxt(top.net)}${isToday ? '' : ' • today\'s Big Dill is still to be decided'}</p>`;
}

function renderAlmost() {
  const main = $('almost-main');
  if (!main) return;
  const days = (crewDetail && crewDetail.dailyAlmost) || [];
  const today = crewDetail && crewDetail.surgeToday;
  if (!days.length) {
    main.innerHTML = '<p class="muted">Nobody\'s come up One Pickle Short yet — no heartbreaker losses (two points or less). Yet.</p>';
    return;
  }
  const dayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const netTxt = (v) => `${v > 0 ? '+' : ''}${fmt(v)} PPI on the day`;
  const top = days[0];
  const isToday = top.date === today;
  main.innerHTML = `
    <div class="surge-winner"><span class="surge-name">${whoHtml(top.playerId, top.name)}</span><span class="almost-count">${top.closeLosses} close loss${top.closeLosses === 1 ? '' : 'es'}</span></div>
    <p class="muted small">${isToday ? 'Today' : dayLabel(top.date)} • ${netTxt(top.net)}${isToday ? '' : ' • today\'s One Pickle Short is still to be decided'}</p>`;
}

/* ---------- Share an award card as an image ----------
   Tapping any of the five daily award cards (or its Share button) draws
   that award onto a square canvas — photo, name, stat, crew, date — and
   hands it to the system share sheet as a PNG, so it can go straight
   into a group chat or any other app. Falls back to a text share, then
   to downloading the image. */
function awardDayLabel(dateStr, today) {
  if (dateStr === today) return 'Today';
  return new Date(dateStr + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
}

function awardShareData(kind) {
  if (!crewDetail || !currentCrew()) return null;
  const today = crewDetail.surgeToday;
  const crewName = currentCrew().name;
  const netTxt = (v) => `${v > 0 ? '+' : ''}${fmt(v)} PPI on the day`;
  const single = (t, emoji, title, stat) => !t ? null : {
    kind, emoji, title, crewName, dateLabel: awardDayLabel(t.date, today),
    players: [{ id: t.playerId, name: t.name }], headline: t.name, stat, extra: '',
  };
  if (kind === 'pimp') {
    const t = (crewDetail.dailyMovers || [])[0];
    return single(t, '🏆', "Today's Pickle P.I.M.P.", t && `+${fmt(t.net)} PPI on the day • ${t.games} game${t.games === 1 ? '' : 's'} played`);
  }
  if (kind === 'limp') {
    const t = (crewDetail.dailyGherkins || [])[0];
    return single(t, '🥒', "Today's L.I.M.P. Pickle", t && `${t.losses} loss${t.losses === 1 ? '' : 'es'} • ${netTxt(t.net)}`);
  }
  if (kind === 'bigdill') {
    const t = (crewDetail.dailyWinners || [])[0];
    return single(t, '🏆', 'The Big Dill', t && `${t.wins} win${t.wins === 1 ? '' : 's'} • ${netTxt(t.net)}`);
  }
  if (kind === 'almost') {
    const t = (crewDetail.dailyAlmost || [])[0];
    return single(t, '🎬', 'One Pickle Short', t && `${t.closeLosses} close loss${t.closeLosses === 1 ? '' : 'es'} • ${netTxt(t.net)}`);
  }
  if (kind === 'pickled') {
    const day = (crewDetail.dailyPickles || [])[0];
    if (!day || !day.games || !day.games.length) return null;
    const g = day.games[0];
    const names = (arr) => arr.map(w => w.name).join(' & ');
    return {
      kind, emoji: '🥒', title: 'Got Pickled and Put Away', crewName,
      dateLabel: awardDayLabel(day.date, today),
      players: [...g.winners, ...g.losers].map(w => ({ id: w.id, name: w.name })),
      headline: `${names(g.winners)} pickled ${names(g.losers)}`,
      stat: String(g.score),
      extra: day.games.length > 1 ? `plus ${day.games.length - 1} more pickling${day.games.length === 2 ? '' : 's'} that day` : '',
    };
  }
  return null;
}

function loadShareImg(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function fitFont(x, text, maxWidth, base, weight = 800) {
  let size = base;
  x.font = `${weight} ${size}px system-ui, -apple-system, sans-serif`;
  while (size > 26 && x.measureText(text).width > maxWidth) {
    size -= 6;
    x.font = `${weight} ${size}px system-ui, -apple-system, sans-serif`;
  }
}

async function drawAwardImage(d) {
  const S = 1080;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const x = c.getContext('2d');
  const grad = x.createLinearGradient(0, 0, 0, S);
  grad.addColorStop(0, '#166534');
  grad.addColorStop(1, '#052e16');
  x.fillStyle = grad;
  x.fillRect(0, 0, S, S);
  x.strokeStyle = 'rgba(250,204,21,.85)';
  x.lineWidth = 10;
  x.strokeRect(24, 24, S - 48, S - 48);
  x.textAlign = 'center';
  x.fillStyle = '#ffffff';
  fitFont(x, `${d.emoji} ${d.title.toUpperCase()}`, S - 150, 72);
  x.fillText(`${d.emoji} ${d.title.toUpperCase()}`, S / 2, 148);
  x.fillStyle = '#facc15';
  x.font = '600 40px system-ui, -apple-system, sans-serif';
  x.fillText(`${d.crewName} • ${d.dateLabel}`, S / 2, 214);

  const drawAvatar = async (p, cx, cy, r) => {
    const rp = rosterPlayer(p.id);
    const photo = (rp && rp.photo) || null;
    const img = photo ? await loadShareImg(photo) : null;
    x.save();
    x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.clip();
    if (img) {
      const scale = Math.max((r * 2) / img.width, (r * 2) / img.height);
      const w = img.width * scale, h = img.height * scale;
      x.drawImage(img, cx - w / 2, cy - h / 2, w, h);
    } else {
      x.fillStyle = '#facc15';
      x.fillRect(cx - r, cy - r, r * 2, r * 2);
      x.fillStyle = '#14532d';
      x.font = `800 ${Math.round(r * 0.95)}px system-ui, -apple-system, sans-serif`;
      x.textBaseline = 'middle';
      x.fillText(initials(p.name), cx, cy + 4);
      x.textBaseline = 'alphabetic';
    }
    x.restore();
    x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2);
    x.strokeStyle = '#facc15'; x.lineWidth = 8; x.stroke();
  };
  const nameLine = (players, y, base) => {
    x.fillStyle = '#ffffff';
    fitFont(x, players.map(p => p.name).join('  &  '), S - 120, base, 700);
    x.fillText(players.map(p => p.name).join('  &  '), S / 2, y);
  };

  if (d.players.length === 1) {
    await drawAvatar(d.players[0], S / 2, 472, 168);
    nameLine(d.players, 752, 92);
    x.fillStyle = '#facc15';
    fitFont(x, d.stat, S - 120, 54, 700);
    x.fillText(d.stat, S / 2, 838);
  } else {
    const winners = d.players.slice(0, 2), losers = d.players.slice(2);
    await drawAvatar(winners[0], S / 2 - 128, 356, 96);
    await drawAvatar(winners[1], S / 2 + 128, 356, 96);
    nameLine(winners, 502, 50);
    x.fillStyle = '#facc15';
    fitFont(x, `PICKLED ${d.stat}`, S - 120, 88);
    x.fillText(`PICKLED ${d.stat}`, S / 2, 618);
    await drawAvatar(losers[0], S / 2 - 128, 726, 96);
    await drawAvatar(losers[1], S / 2 + 128, 726, 96);
    nameLine(losers, 872, 50);
  }
  /* The PPI badge rides in the bottom-right corner of every shared award
     card — the brand travels with the brag (Larry, Dec 9, 2026). */
  const badgeImg = await loadShareImg('/icon-512.png');
  if (badgeImg) {
    const bs = 116; // new logo is full-bleed transparent — no circle clip, rim intact
    x.drawImage(badgeImg, 968 - bs / 2, 950 - bs / 2, bs, bs);
  }
  x.fillStyle = 'rgba(255,255,255,.78)';
  x.font = '600 34px system-ui, -apple-system, sans-serif';
  x.fillText('PPI • ppbr.onrender.com', S / 2, 998);
  return new Promise((resolve) => c.toBlob(resolve, 'image/png'));
}

async function shareAward(kind) {
  const d = awardShareData(kind);
  if (!d) { toast('No winner yet — log a game first, then share the brag.'); return; }
  const text = `${d.emoji} ${d.title} — ${d.headline}: ${d.stat}${d.extra ? ` (${d.extra})` : ''} • ${d.crewName}, ${d.dateLabel} • PPI`;
  let blob = null;
  try { blob = await drawAwardImage(d); } catch (e) { blob = null; }
  if (blob) {
    const file = new File([blob], 'ppi-award.png', { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: d.title, text }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
  }
  if (navigator.share) {
    try { await navigator.share({ title: d.title, text }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  if (blob) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ppi-award.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } else {
    toast('Sharing is not available on this device.');
  }
}

function renderAwards() {
  const el = $('award-history');
  if (!el) return;
  const days = (crewDetail && crewDetail.awardHistory) || [];
  if (!days.length) {
    el.innerHTML = '<p class="muted">No awards yet — the first day of games starts the history.</p>';
    return;
  }
  const dayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  el.innerHTML = days.map(d => {
    const lines = [];
    if (d.pimp) lines.push(`<div class="award-line"><span class="award-tag">🏆 Pickle P.I.M.P.</span>${whoHtml(d.pimp.playerId, d.pimp.name)}<span class="surge-net-sm">+${fmt(d.pimp.net)}</span></div>`);
    if (d.winner) lines.push(`<div class="award-line"><span class="award-tag">🏆 The Big Dill</span>${whoHtml(d.winner.playerId, d.winner.name)}<span class="muted small">${d.winner.wins} win${d.winner.wins === 1 ? '' : 's'}</span></div>`);
    if (d.limp) lines.push(`<div class="award-line"><span class="award-tag">🥒 L.I.M.P. Pickle</span>${whoHtml(d.limp.playerId, d.limp.name)}<span class="muted small">${d.limp.losses} loss${d.limp.losses === 1 ? '' : 'es'}</span></div>`);
    if (d.almost) lines.push(`<div class="award-line"><span class="award-tag">🥒 One Pickle Short</span>${whoHtml(d.almost.playerId, d.almost.name)}<span class="muted small">${d.almost.closeLosses} close loss${d.almost.closeLosses === 1 ? '' : 'es'}</span></div>`);
    for (const g of (d.pickles || [])) {
      lines.push(`<div class="award-line"><span class="award-tag">🥒 Pickled</span>${g.winners.map(w => whoHtml(w.id, w.name)).join('<span class="muted"> & </span>')}<span class="muted small">blanked</span>${g.losers.map(w => whoHtml(w.id, w.name)).join('<span class="muted"> & </span>')}<span class="muted small">${g.score}</span></div>`);
    }
    return `<div class="award-day"><div class="award-date">${dayLabel(d.date)}</div>${lines.join('')}</div>`;
  }).join('');
}

/* Awards visibility (regular crews AND Quick Pickle Seshes). The API always
   returns the computed awards; these settings only show or hide award
   presentation: the five daily cards, Award history, and — for a sesh —
   the breakdown's award lines (#sesh-awards). The sesh card itself, its
   status line (#sesh-sub), and the This sesh is over button are NOT awards, so
   they are never touched here and stay usable while awards are hidden. */
function applyAwardVisibility(visible) {
  document.querySelectorAll('[data-award-card]').forEach(card => card.classList.toggle('hidden', !visible));
  const history = $('award-history-card');
  if (history) history.classList.toggle('hidden', !visible);
  const seshAwards = $('sesh-awards');
  if (seshAwards) seshAwards.classList.toggle('hidden', !visible);
}

function renderAwardSettings() {
  const settings = $('crew-awards-settings');
  if (!settings) return;
  const crew = currentCrew();
  if (!crew || !crewDetail || crewDetail.crew.id !== crew.id) {
    settings.classList.add('hidden');
    applyAwardVisibility(true);
    return;
  }
  const isSesh = crewDetail.crew.kind === 'sesh';
  const crewOn = crewDetail.crew.showAwards !== false;
  const myOn = crewDetail.myShowAwards !== null && crewDetail.myShowAwards !== undefined
    ? crewDetail.myShowAwards !== false
    : crew.myShowAwards !== false;
  settings.classList.remove('hidden');
  $('my-show-awards-label').textContent = isSesh ? 'Show awards on my screen' : 'Show daily awards on my screen';
  const myBox = $('my-show-awards');
  myBox.checked = myOn;
  myBox.disabled = !crewOn;
  // The group-wide toggle lives in the Admin dropdown (Dec 11, 2026).
  $('crew-awards-msg').textContent = !crewOn
    ? (isSesh
      ? 'Awards are off for this sesh, so they\'re hidden for everyone. Games still count.'
      : 'Daily awards are off for this crew, so they\'re hidden for everyone. Games still count.')
    : (!myOn
      ? (isSesh ? 'Awards are hidden on your screen. Games still count.' : 'Daily awards are hidden on your screen. Games still count.')
      : '');
  applyAwardVisibility(crewOn && myOn);
}

function syncAwardSetting(crewId, patch) {
  const entry = myCrews.find(c => c.id === crewId);
  if (entry) Object.assign(entry, patch);
  if (crewDetail && crewDetail.crew.id === crewId) {
    if (patch.showAwards !== undefined) crewDetail.crew.showAwards = patch.showAwards;
    if (patch.myShowAwards !== undefined) crewDetail.myShowAwards = patch.myShowAwards;
  }
}

async function saveAwardSetting(scope, checkbox) {
  const crew = currentCrew();
  if (!crew) return;
  const wanted = checkbox.checked;
  checkbox.disabled = true;
  try {
    const data = await api(`/api/crews/${crew.id}/${scope === 'crew' ? 'awards-setting' : 'my-awards-setting'}`, {
      method: 'POST',
      body: { playerId: me.id, showAwards: wanted },
    });
    if (data.crews) myCrews = data.crews;
    syncAwardSetting(crew.id, scope === 'crew' ? { showAwards: data.showAwards } : { myShowAwards: data.myShowAwards });
  } catch (e) {
    toast(e.message);
  }
  // Re-render from confirmed state (or the old state after an error). The
  // award DOM is already loaded, so this hides/shows it without a reload.
  renderAwardSettings();
  renderCrewAdmin();
}

/* Add a crew on the crew menu (Larry, Dec 11, 2026): crews are where
   you curate your pickleball friends, so this panel only starts or
   joins a standing crew. Add a sesh goes straight to the one Create
   a sesh flow — the organized games live there. */
function openAddCrew() {
  $('add-crew-sesh-panel').classList.remove('hidden');
  $('btn-add-crew').classList.add('primary');
  $('create-crew-msg').textContent = '';
}

/* Crew tab stacked top to bottom (Larry, Dec 10, 2026): SESHES FIRST
   — live, then pending scheduled, then recently over still inside
   their 24-hour final-stats window — and regular CREWS SECOND. A
   started scheduled sesh appears once, as its crew; the server sends
   only unstarted scheduled seshes in mySeshSessions. */
function renderMyCrews() {
  const list = $('my-crews-list');
  if (!list) return;
  const rank = { live: 0, pending: 1, over: 2 };
  const seshCrews = myCrews.filter(c => c.kind === 'sesh').map(c => ({
    type: 'crew', status: c.seshStatus || 'live', crew: c,
    at: c.isOver ? c.overAt : (c.scheduledStartsAt || c.createdAt),
  }));
  const seshSessions = (mySeshSessions || []).map(x => ({
    type: 'session', status: x.seshStatus || 'pending', session: x,
    at: x.isOver ? x.overAt : x.startsAt,
  }));
  const seshes = [...seshCrews, ...seshSessions].sort((a, b) =>
    (rank[a.status] ?? 1) - (rank[b.status] ?? 1) ||
    (a.status === 'over'
      ? new Date(b.at) - new Date(a.at)
      : new Date(a.at) - new Date(b.at)));
  const crews = myCrews.filter(c => c.kind !== 'sesh');
  if (!seshes.length && !crews.length) {
    list.innerHTML = '<p class="muted">You\'re not in any seshes or crews yet — add one below.</p>';
    return;
  }
  const crewRow = (c) => `
    <button class="crew-row" data-crew-id="${c.id}">
      <span class="crew-row-main">
        <span class="crew-row-name">${c.kind === 'sesh' ? '⚡' : '👥'} ${esc(c.name)}</span>
        <span class="muted small crew-row-meta">${c.memberCount} player${c.memberCount === 1 ? '' : 's'}${c.kind === 'sesh' ? (c.isOver ? ' • over • final stats' : ' • live') : ''}${c.createdBy === (me && me.id) ? ' • you started it' : ''}</span>
      </span>
      <span class="crew-row-chev">›</span>
    </button>`;
  const sessionRow = (x) => `
    <button class="crew-row" data-sesh-session-token="${esc(x.token)}">
      <span class="crew-row-main">
        <span class="crew-row-name">⚡ ${esc(sessTitle(x))}</span>
        <span class="muted small crew-row-meta">${esc(fmtSessionWhen(x))} • ${x.confirmedCount} of ${x.spots}${x.isOver ? ' • over • final stats' : x.isOrganizer ? ' • you\'re hosting' : ' • you\'re in'}</span>
      </span>
      <span class="crew-row-chev">›</span>
    </button>`;
  list.innerHTML =
    (seshes.length ? `<h3 class="crew-section-title">⚡ Seshes</h3>` +
      seshes.map(x => x.type === 'crew' ? crewRow(x.crew) : sessionRow(x.session)).join('') : '') +
    (crews.length ? `<h3 class="crew-section-title">👥 Crews</h3>` + crews.map(crewRow).join('') : '');
  list.querySelectorAll('[data-crew-id]').forEach(b =>
    b.addEventListener('click', () => openCrewDetail(Number(b.dataset.crewId))));
  list.querySelectorAll('[data-sesh-session-token]').forEach(b =>
    b.addEventListener('click', () => openSession(b.dataset.seshSessionToken, 'crew')));
}

/* ================= SESH GAME FORMATS =================
   Round Robin / Popcorn / King of the Court. Matchups do not use PPI:
   Round Robin rotates, Popcorn draws fresh, and King of the Court starts
   random and then moves people only from that day's results. Every format game moves
   PPI. The server assigns every court; this screen only shows rounds,
   takes scores, and lets the organizer drive the roster. */
const FORMAT_INFO = {
  open_play: { label: 'Open Play' },
  round_robin: { label: 'Round Robin', icon: '🔄' },
  popcorn: { label: 'Popcorn', icon: '🍿' },
  king_of_court: { label: 'King of the Court', icon: '👑' },
};
/* A real pickleball paddle (Larry, Dec 11, 2026): wide solid face with
   an edge guard, short handle, and a fluorescent perforated ball. The
   table-tennis emoji is a round red ping-pong paddle, so it never
   stands in for Open Play anywhere in the app. */
const PICKLEBALL_PADDLE_SVG = '<svg class="pickleball-paddle-icon" viewBox="0 0 48 48" aria-hidden="true" focusable="false"><g transform="rotate(-7 19 25)"><rect x="4" y="3" width="29" height="30" rx="9" fill="#14231a" stroke="#1d9e57" stroke-width="3"/><rect x="8.5" y="7.5" width="20" height="21" rx="6" fill="#1d4030"/><path d="M8.5 24 28.5 10.5v6L13.5 28.5h-5Z" fill="#c8f31d"/><rect x="15" y="32" width="7.5" height="14" rx="2" fill="#14231a"/><path d="M16.2 37h5M16.2 40.5h5" stroke="#c8f31d" stroke-width="1.7" stroke-linecap="round"/></g><circle cx="38" cy="9" r="8" fill="#c8f31d" stroke="#83ad00" stroke-width="1.5"/><g fill="#5f7d00"><circle cx="35" cy="6" r="1.3"/><circle cx="40.5" cy="5.5" r="1.3"/><circle cx="38" cy="9.5" r="1.3"/><circle cx="34.5" cy="12" r="1.3"/><circle cx="42" cy="11.5" r="1.3"/></g></svg>';
function formatIconHtml(value) {
  const info = FORMAT_INFO[value];
  return info && info.icon ? esc(info.icon) : PICKLEBALL_PADDLE_SVG;
}
let formatScoreOpenId = null;
let formatRosterState = null; // {key, players:[], selected:Set} — survives a manual refresh
let formatWalkupTimer = null;
let formatBusy = false;

function formatLabel(value, supplied) {
  return supplied || (FORMAT_INFO[value] && FORMAT_INFO[value].label) || 'Open Play';
}
function selectedPlanFormat() {
  const picked = document.querySelector('input[name="plan-game-format"]:checked');
  return picked ? picked.value : 'open_play';
}
function formatNoteText(format) {
  return format === 'king_of_court'
    ? 'Round 1 is random, then wins and losses move people up and down. Matchups don’t use PPI — every game still moves everyone’s PPI.'
    : format === 'popcorn'
      ? 'A fresh random draw every round. Matchups don’t use PPI — every game still moves everyone’s PPI.'
      : 'The rotation spreads partners, opponents and sit-outs out. Matchups don’t use PPI — every game still moves everyone’s PPI.';
}
function fmtPpi(p) {
  const n = Number(p && (p.ppbr !== undefined ? p.ppbr : p.ppi !== undefined ? p.ppi : p.rating));
  return Number.isFinite(n) ? fmt(n) : '—';
}
function fmtAvatar(p) {
  if (p && p.photo) return `<img class="fmt-avatar" src="${esc(p.photo)}" alt="">`;
  const name = (p && p.name) || '?';
  return `<span class="fmt-avatar fmt-initials${me && p && p.id === me.id ? ' you' : ''}">${esc(initials(name))}</span>`;
}
function fmtPlayerHtml(p) {
  if (!p) return '';
  return `<span class="fmt-player">${fmtAvatar(p)}<span class="fmt-player-text">
    <strong>${esc(p.name || 'Player')}${me && p.id === me.id ? ' (you)' : ''}</strong>
    <small>${esc(fmtPpi(p))} PPI</small></span></span>`;
}
function fmtDiff(n) {
  const v = Number(n) || 0;
  return v > 0 ? `+${v}` : String(v);
}
function fmtPlural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

function ensureFormatRoster(fs, crew, mode) {
  const key = `${crew.id}:${fs.sessionId || ''}:${mode}:${mode === 'next' ? (fs.currentRoundNo || 0) : 0}`;
  const base = new Map();
  if (mode === 'first') {
    for (const p of fs.confirmed || []) if (p) base.set(p.id, { player: p, selected: true });
    for (const a of fs.attendees || []) if (a && a.player) base.set(a.player.id, { player: a.player, selected: a.active !== false });
    /* A crew sesh (Larry, Dec 11, 2026): people already in the sesh —
       its roster and the organizer — start checked, and the rest of
       the crew is listed UNchecked, ready to tap who's here. Nobody
       is put in a game just for being in the crew. */
    if (crewDetail && crewDetail.crew.id === crew.id) {
      for (const p of crewDetail.roster || []) if (p) base.set(p.id, { player: p, selected: true });
    }
    if (fs.organizerId && base.has(fs.organizerId)) base.get(fs.organizerId).selected = true;
    else if (me && fs.organizerId === me.id) base.set(me.id, { player: me, selected: true });
    for (const p of (fs.sourceCrew && fs.sourceCrew.members) || []) {
      if (p && !base.has(p.id)) base.set(p.id, { player: p, selected: false });
    }
  } else {
    /* Later rounds stay uncluttered: the people actually playing,
       plus walk-up search — the unchecked crew is not re-listed. */
    for (const a of fs.attendees || []) if (a && a.player) base.set(a.player.id, { player: a.player, selected: a.active !== false });
    if (!base.size) for (const p of fs.confirmed || []) if (p) base.set(p.id, { player: p, selected: true });
  }
  if (!formatRosterState || formatRosterState.key !== key) {
    formatRosterState = {
      key,
      players: [...base.values()].map(x => x.player),
      selected: new Set([...base.values()].filter(x => x.selected).map(x => x.player.id)),
    };
  } else {
    // A refresh can reveal a newly confirmed player without wiping the
    // organizer's checkbox edits or walk-ups already added on this phone.
    const known = new Set(formatRosterState.players.map(p => p.id));
    for (const x of base.values()) {
      if (!known.has(x.player.id)) {
        formatRosterState.players.push(x.player);
        if (x.selected) formatRosterState.selected.add(x.player.id);
      }
    }
  }
  return formatRosterState;
}
function formatMath(fs, count) {
  const courtCount = Math.max(1, Number(fs.courtCount) || 1);
  const courtsUsed = Math.min(courtCount, Math.floor(count / 4));
  const sitting = courtsUsed ? count - courtsUsed * 4 : count;
  let problem = '';
  if (count < 4) problem = 'You need at least 4 players for a round.';
  else if (fs.gameFormat === 'king_of_court' && courtsUsed < 2) problem = 'King of the Court needs at least 2 courts and 8 players here.';
  return {
    courtsUsed, sitting, problem,
    text: courtsUsed
      ? `${fmtPlural(count, 'player')}, ${fmtPlural(courtsUsed, 'court')} — ${sitting ? `${sitting} sit${sitting === 1 ? 's' : ''} each round` : 'nobody sits'}`
      : `${fmtPlural(count, 'player')} checked`,
  };
}
function formatRosterHtml(fs, crew, mode, nextRoundNo) {
  const state = ensureFormatRoster(fs, crew, mode);
  const math = formatMath(fs, state.selected.size);
  return `<div class="card fmt-card">
    <h2>${mode === 'first' ? 'Who’s here?' : `Who’s in for Round ${esc(nextRoundNo)}?`}</h2>
    <p class="muted small">${mode === 'first'
      ? (fs.sourceCrew
          ? `${esc(fs.sourceCrew.name)} is listed below — tap who’s here. Anyone already in the sesh is checked; search below to add someone else who has a PPI card.`
          : fs.isQuick
            ? 'Everyone in this sesh is already checked. Search below to add anyone here who has a PPI card.'
            : 'Confirmed players are already checked. Uncheck no-shows, or add a walk-up who has a PPI card.')
      : 'Add late arrivals or uncheck anyone heading out. Games already played never change.'}</p>
    <div class="fmt-check-list">
      ${state.players.length ? state.players.map(p => `<label class="fmt-check-row">
        <input type="checkbox" data-format-player="${esc(p.id)}"${state.selected.has(p.id) ? ' checked' : ''}>
        ${fmtPlayerHtml(p)}</label>`).join('') : (fs.isQuick ? '<p class="muted">Just you so far — add the players here below.</p>' : '<p class="muted">Nobody is confirmed yet — add a walk-up below.</p>')}
    </div>
    <label class="fmt-walkup-label">${fs.isQuick && mode === 'first' ? 'Add a player who’s here' : 'Add a walk-up'}
      <input id="format-walkup-query" type="text" placeholder="Start typing a name…" autocomplete="off">
    </label>
    <div id="format-walkup-results"></div>
    <p id="format-walkup-msg" class="muted small"></p>
    <p id="format-math" class="fmt-math">${esc(math.text)}${math.problem ? ` · ${esc(math.problem)}` : ''}</p>
    <button id="btn-format-start-round" class="btn primary big" type="button"${math.problem ? ' disabled' : ''}>Start Round ${esc(nextRoundNo)}</button>
  </div>`;
}
function formatStandingsHtml(fs) {
  const rows = (fs.standings || []).filter(x => x && x.player);
  if (!rows.length || !rows.some(x => Number(x.games) > 0)) return '';
  return `<div class="card fmt-card">
    <h2>Standings</h2>
    <p class="muted small">Ranked by win percentage, then point difference.</p>
    <div class="fmt-standings" role="table" aria-label="Session standings">
      <div class="fmt-standing-row fmt-standing-head" role="row"><span>#</span><span>Player</span><span>W–L</span><span>Pt diff</span></div>
      ${rows.map((x, i) => `<div class="fmt-standing-row${me && x.player.id === me.id ? ' you' : ''}" role="row">
        <span class="fmt-rank">${esc(x.rank || i + 1)}</span>
        <span class="fmt-standing-player">${fmtPlayerHtml(x.player)}</span>
        <strong>${esc(x.wins || 0)}–${esc(x.losses || 0)}</strong>
        <strong class="${Number(x.pointDiff) < 0 ? 'fmt-negative' : Number(x.pointDiff) > 0 ? 'fmt-positive' : ''}">${esc(fmtDiff(x.pointDiff))}</strong>
      </div>`).join('')}
    </div>
  </div>`;
}
function formatPodiumHtml(fs) {
  if (!fs.podium || !fs.podium.length) return '';
  const medals = { 1: '🥇', 2: '🥈', 3: '🥉' };
  const placeNames = { 1: '1st', 2: '2nd', 3: '3rd' };
  /* Actual podium positions, even when a place is missing: 2nd left,
     1st centre and tallest, 3rd right. A 1,1,3 finish therefore has
     both winners sharing the centre block and no invented 2nd. */
  const columns = { 2: 1, 1: 2, 3: 3 };
  const byPlace = new Map(fs.podium.filter(x => x && x.entries && x.entries.length).map(x => [Number(x.place), x]));
  const ordered = [2, 1, 3].filter(place => byPlace.has(place));
  if (!ordered.length) return '';
  /* Tasteful, deterministic confetti — celebration without animation
     or anything moving around while people are trying to read names. */
  const confetti = [
    [5, 9, '#c8f31d', 24], [13, 22, '#ffd23f', -18], [20, 7, '#58d68d', 42],
    [29, 17, '#ffffff', 12], [38, 6, '#ffd23f', -32], [47, 13, '#c8f31d', 18],
    [56, 5, '#58d68d', -12], [64, 16, '#ffffff', 36], [73, 8, '#c8f31d', -24],
    [82, 19, '#ffd23f', 16], [90, 7, '#58d68d', 44], [95, 25, '#c8f31d', -16],
    [8, 38, '#58d68d', 30], [92, 42, '#ffd23f', -28], [17, 31, '#ffffff', 8],
    [84, 33, '#ffffff', 20],
  ].map(([left, top, color, turn], i) =>
    `<i class="${i % 3 === 0 ? 'dot' : ''}" style="left:${left}%;top:${top}%;background:${color};transform:rotate(${turn}deg)"></i>`).join('');
  return `<div class="card fmt-card fmt-podium-card">
    <div class="fmt-confetti" aria-hidden="true">${confetti}</div>
    <div class="fmt-podium-head">
      <span class="fmt-podium-trophy" aria-hidden="true">🏆</span>
      <h2>Session podium</h2>
    </div>
    <div class="fmt-podium">
      ${ordered.map(place => {
        const entries = byPlace.get(place).entries.filter(x => x && x.player);
        return `<div class="fmt-podium-place place-${place}" style="grid-column:${columns[place]}">
        <div class="fmt-podium-winners${entries.length > 1 ? ' tied' : ''}">
          <div class="fmt-podium-avatars">
            ${entries.map(x => fmtAvatar(x.player)).join('')}
            <span class="fmt-medal" aria-hidden="true">${medals[place] || '🏅'}</span>
          </div>
          ${entries.length > 1 ? '<span class="fmt-podium-tie">Tie</span>' : ''}
          <div class="fmt-podium-names">${entries.map(x => `
            <div class="fmt-podium-player"><strong>${esc(x.player.name || 'Player')}</strong>
            <small>${esc(x.wins || 0)}–${esc(x.losses || 0)} · ${esc(fmtDiff(x.pointDiff))}</small></div>`).join('')}
          </div>
        </div>
        <div class="fmt-podium-block"><span>${esc(placeNames[place] || place)}</span></div>
      </div>`;
      }).join('')}
    </div>
  </div>`;
}
function formatScorePanelHtml(m) {
  const teamName = (team) => (team || []).map(p => esc((p && (p.firstName || (p.name || '').split(' ')[0])) || 'Player')).join(' &amp; ');
  const a = m.scoreA === null || m.scoreA === undefined ? 11 : m.scoreA;
  const b = m.scoreB === null || m.scoreB === undefined ? 0 : m.scoreB;
  const stepper = (side, value, team) => `<div class="fmt-score-team">
      <div class="fmt-score-names">${teamName(team)}</div>
      <div class="fmt-stepper">
        <button class="btn" type="button" data-format-step="${side}:-1" aria-label="One less point">−</button>
        <input id="format-score-${side}-${esc(m.id)}" type="number" min="0" max="99" step="1" inputmode="numeric" value="${esc(value)}" aria-label="${side === 'a' ? 'First' : 'Second'} team score">
        <button class="btn" type="button" data-format-step="${side}:1" aria-label="One more point">+</button>
      </div>
    </div>`;
  return `<div class="fmt-score-panel">
    ${stepper('a', a, m.teamA)}
    <div class="fmt-vs">vs</div>
    ${stepper('b', b, m.teamB)}
    <button class="btn primary big" type="button" data-format-save-score="${esc(m.id)}">Save score</button>
    <button class="btn linklike fmt-cancel" type="button" data-format-cancel-score>Cancel</button>
    <p class="muted small fmt-score-note">This game moves everyone’s PPI. Anyone in it can veto it within 24 hours in My games.</p>
  </div>`;
}
function formatMatchHtml(fs, round, m, isCurrent, isOrganizer, isOver) {
  const players = [...(m.teamA || []), ...(m.teamB || [])].filter(Boolean);
  const mine = !!(me && players.some(p => p.id === me.id));
  const scored = m.scoreA !== null && m.scoreA !== undefined && m.scoreB !== null && m.scoreB !== undefined;
  const vetoed = m.status === 'voided'; // backend: pending | counted | voided
  const canEnter = !isOver && !vetoed && !scored && (isOrganizer || (mine && isCurrent));
  const canFix = !isOver && !vetoed && scored && (isOrganizer || (mine && isCurrent));
  const open = String(formatScoreOpenId) === String(m.id) && (canEnter || canFix);
  return `<div class="fmt-court${mine ? ' mine' : ''}">
    <div class="fmt-court-head"><h3>Court ${esc(m.courtNo)}${mine ? ' <span class="fmt-my-court">Your court</span>' : ''}</h3>
      <span class="fmt-status${scored && !vetoed ? ' final' : ''}">${vetoed ? 'Vetoed' : scored ? 'Final' : 'Playing'}</span></div>
    <div class="fmt-matchup">
      <div class="fmt-team">${(m.teamA || []).map(fmtPlayerHtml).join('')}</div>
      <div class="fmt-vs">vs</div>
      <div class="fmt-team">${(m.teamB || []).map(fmtPlayerHtml).join('')}</div>
    </div>
    ${scored ? `<div class="fmt-final-score">${esc(m.scoreA)}–${esc(m.scoreB)}${vetoed ? '' : ' ✓'}<small>${vetoed ? 'Vetoed — PPI reversed' : 'Score in'}</small></div>` : ''}
    ${open ? formatScorePanelHtml(m) : canEnter
      ? `<button class="btn primary big" type="button" data-format-open-score="${esc(m.id)}">Enter score</button>`
      : canFix ? `<button class="btn fmt-fix" type="button" data-format-open-score="${esc(m.id)}">Fix score</button>` : ''}
  </div>`;
}
function formatRoundHtml(fs, round, isCurrent, isOrganizer, isOver) {
  const matches = round.matches || [];
  const total = round.total !== undefined ? round.total : matches.length;
  const scoresIn = round.scoresIn !== undefined ? round.scoresIn : matches.filter(m => m.scoreA !== null && m.scoreA !== undefined).length;
  const sitOuts = (round.sitOuts || []).filter(Boolean);
  const unscored = matches.filter(m => m.scoreA === null || m.scoreA === undefined);
  const swap = isCurrent && isOrganizer && !isOver && !round.complete && sitOuts.length && unscored.length ? `
    <details class="fmt-swap"><summary>Swap a sitter in</summary>
      <p class="muted small">For a mid-round departure, before that court’s score is entered.</p>
      <label>Coming out<select id="format-swap-out">
        ${unscored.flatMap(m => [...(m.teamA || []), ...(m.teamB || [])].filter(Boolean)
          .map(p => `<option value="${esc(m.id)}:${esc(p.id)}">${esc(p.name || 'Player')} · Court ${esc(m.courtNo)}</option>`)).join('')}
      </select></label>
      <label>Sitter going in<select id="format-swap-in">
        ${sitOuts.map(p => `<option value="${esc(p.id)}">${esc(p.name || 'Player')}</option>`).join('')}
      </select></label>
      <button class="btn" type="button" id="btn-format-swap">Make the swap</button>
    </details>` : '';
  return `<div class="fmt-round">
    <div class="fmt-progress-line"><strong>${esc(scoresIn)} of ${esc(total)} scores in</strong>
      <span class="muted small">${fmtPlural(matches.length, 'court')}</span></div>
    <div class="fmt-progress" aria-hidden="true"><i style="width:${total ? Math.min(100, scoresIn / total * 100) : 0}%"></i></div>
    ${matches.map(m => formatMatchHtml(fs, round, m, isCurrent, isOrganizer, isOver)).join('')}
    ${sitOuts.length ? `<div class="fmt-sitouts"><strong>Sitting this round</strong>
      <div>${sitOuts.map(fmtPlayerHtml).join('')}</div></div>` : ''}
    ${swap}
  </div>`;
}

function renderFormatSesh() {
  const wrap = $('format-sesh-card');
  if (!wrap) return;
  const crew = currentCrew();
  const fs = crewDetail && crewDetail.formatSesh;
  if (!crew || !crewDetail || crewDetail.crew.id !== crew.id || !fs) {
    wrap.classList.add('hidden'); wrap.innerHTML = ''; return;
  }
  wrap.classList.remove('hidden');
  const isOrganizer = !!(me && fs.organizerId === me.id);
  const isOver = !!(fs.isOver || crewDetail.crew.isOver);
  const rounds = [...(fs.rounds || [])].sort((a, b) => a.roundNo - b.roundNo);
  const current = rounds.find(r => r.roundNo === fs.currentRoundNo) || rounds[rounds.length - 1] || null;
  const previous = current ? rounds.filter(r => r.roundNo !== current.roundNo) : [];
  const label = formatLabel(fs.gameFormat, fs.formatLabel);
  const target = Number(fs.roundsTarget) || 6;
  const title = isOver ? 'Final standings'
    : !current ? 'Ready when you are'
    : `Round ${current.roundNo}${current.roundNo <= target ? ` of ${target}` : ''}`;
  let body = '';

  if (isOver) {
    body += formatPodiumHtml(fs) + formatStandingsHtml(fs);
    if (rounds.length) body += `<div class="card fmt-card"><details class="fmt-previous">
      <summary>All rounds</summary>${rounds.map(r => `<h3 class="fmt-old-round">Round ${esc(r.roundNo)}</h3>
      ${formatRoundHtml(fs, r, false, isOrganizer, true)}`).join('')}</details></div>`;
    if (!rounds.length) body += '<div class="card fmt-card"><p class="muted">This sesh ended before a round was started.</p></div>';
    else if (!(fs.standings || []).some(x => Number(x.games) > 0)) body = '<div class="card fmt-card"><p class="muted">No counted games, so there is no podium or final standings.</p></div>' + body;
  } else if (!current) {
    body += isOrganizer
      ? formatRosterHtml(fs, crew, 'first', 1)
      : `<div class="card fmt-card"><h2>Waiting for Round 1</h2>
         <p class="muted">The organizer will check who’s here and start the first round. Tap Refresh when they do — your court will show up right here.</p></div>`;
  } else {
    body += `<div class="card fmt-card">${formatRoundHtml(fs, current, true, isOrganizer, false)}</div>`;
    body += formatStandingsHtml(fs);
    if (current.complete) {
      const next = current.roundNo + 1;
      const targetNote = current.roundNo >= target
        ? `That’s your ${target}-round target. Keep going if the courts are still yours, or wrap it up below.`
        : `${target} rounds is only a target — stop after any round, or keep going past it.`;
      body += isOrganizer
        ? `<p class="fmt-target-note">${esc(targetNote)}</p>` + formatRosterHtml(fs, crew, 'next', next)
        : `<div class="card fmt-card"><h2>Round ${esc(current.roundNo)} is in</h2>
           <p class="muted">Waiting for the organizer to start Round ${esc(next)} or wrap up the sesh. ${esc(targetNote)}</p></div>`;
    }
    if (previous.length) body += `<div class="card fmt-card"><details class="fmt-previous"${previous.some(r => (r.matches || []).some(m => String(m.id) === String(formatScoreOpenId))) ? ' open' : ''}>
      <summary>Previous rounds</summary>${previous.map(r => `<h3 class="fmt-old-round">Round ${esc(r.roundNo)}</h3>
      ${formatRoundHtml(fs, r, false, isOrganizer, false)}`).join('')}</details></div>`;
  }

  wrap.innerHTML = `<div class="card fmt-card fmt-head">
      <div class="fmt-eyebrow">${formatIconHtml(fs.gameFormat)} ${esc(label)}</div>
      <div class="fmt-head-row"><h1>${esc(title)}</h1>
        <button class="btn fmt-refresh" type="button" id="btn-format-refresh">↻ Refresh</button></div>
      <p class="muted small">${fmtPlural(Number(fs.courtCount) || 1, 'court')} · ${esc(target)}-round target · every game moves PPI</p>
      ${isOrganizer && !isOver ? '<button class="btn linklike" type="button" id="btn-format-end-scroll">Done playing? End the sesh in Admin</button>' : ''}
    </div>${body}`;
  wireFormatSesh(fs, crew);
}

function updateFormatMath(fs) {
  if (!formatRosterState) return;
  const math = formatMath(fs, formatRosterState.selected.size);
  const line = $('format-math');
  if (line) line.textContent = math.text + (math.problem ? ` · ${math.problem}` : '');
  const start = $('btn-format-start-round');
  if (start) start.disabled = !!math.problem || formatBusy;
}
async function formatAction(work, success) {
  if (formatBusy) return;
  formatBusy = true;
  try {
    await work();
    formatScoreOpenId = null;
    await refreshAll();
    if (success) toast(success);
  } catch (e) { toast(e.message); }
  finally { formatBusy = false; }
}
function wireFormatSesh(fs, crew) {
  const wrap = $('format-sesh-card');
  if (!wrap) return;
  const refresh = $('btn-format-refresh');
  if (refresh) refresh.addEventListener('click', async () => {
    refresh.disabled = true; refresh.textContent = 'Refreshing…';
    try { await refreshAll(); } catch (e) { toast(e.message); refresh.disabled = false; refresh.textContent = '↻ Refresh'; }
  });
  const endScroll = $('btn-format-end-scroll');
  if (endScroll) endScroll.addEventListener('click', () => {
    crewAdminOpen = true; renderCrewAdmin();
    const card = $('crew-admin');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  wrap.querySelectorAll('[data-format-player]').forEach(box => box.addEventListener('change', () => {
    const id = Number(box.dataset.formatPlayer);
    if (box.checked) formatRosterState.selected.add(id); else formatRosterState.selected.delete(id);
    updateFormatMath(fs);
  }));
  const query = $('format-walkup-query');
  if (query) query.addEventListener('input', () => {
    clearTimeout(formatWalkupTimer);
    formatWalkupTimer = setTimeout(async () => {
      const q = query.value.trim();
      const results = $('format-walkup-results'), msg = $('format-walkup-msg');
      if (!results || !msg) return;
      if (!q) { results.innerHTML = ''; msg.textContent = ''; return; }
      try {
        const d = await api(`/api/players/search?by=${me.id}&q=${encodeURIComponent(q)}`);
        const known = new Set(formatRosterState.players.map(p => p.id));
        const found = (d.results || []).filter(p => p && !known.has(p.id));
        results.innerHTML = found.map(p => `<div class="fmt-walkup-row">${fmtPlayerHtml(p)}
          <button class="btn" type="button" data-format-walkup="${esc(p.id)}">Add</button></div>`).join('');
        msg.textContent = found.length ? '' : 'No other PPI player matches that name. A walk-up needs their own PPI card first.';
        results.querySelectorAll('[data-format-walkup]').forEach(btn => btn.addEventListener('click', () => {
          const p = found.find(x => String(x.id) === btn.dataset.formatWalkup);
          if (!p) return;
          formatRosterState.players.push(p);
          formatRosterState.selected.add(p.id);
          renderFormatSesh();
        }));
      } catch (e) { msg.textContent = e.message; }
    }, 250);
  });
  const start = $('btn-format-start-round');
  if (start) start.addEventListener('click', () => formatAction(async () => {
    start.disabled = true;
    await api(`/api/crews/${crew.id}/format/start-round`, {
      method: 'POST',
      body: { playerId: me.id, playerIds: [...formatRosterState.selected] },
    });
    formatRosterState = null;
  }, 'Round started — check your court!'));
  wrap.querySelectorAll('[data-format-open-score]').forEach(btn => btn.addEventListener('click', () => {
    formatScoreOpenId = btn.dataset.formatOpenScore;
    renderFormatSesh();
  }));
  wrap.querySelectorAll('[data-format-cancel-score]').forEach(btn => btn.addEventListener('click', () => {
    formatScoreOpenId = null;
    renderFormatSesh();
  }));
  wrap.querySelectorAll('[data-format-step]').forEach(btn => btn.addEventListener('click', () => {
    const [side, delta] = btn.dataset.formatStep.split(':');
    const input = $(`format-score-${side}-${formatScoreOpenId}`);
    if (input) input.value = Math.max(0, Math.min(99, (Number(input.value) || 0) + Number(delta)));
  }));
  wrap.querySelectorAll('[data-format-save-score]').forEach(btn => btn.addEventListener('click', () => {
    const matchId = btn.dataset.formatSaveScore;
    const scoreA = Number($(`format-score-a-${matchId}`).value);
    const scoreB = Number($(`format-score-b-${matchId}`).value);
    if (!Number.isInteger(scoreA) || !Number.isInteger(scoreB) || scoreA < 0 || scoreB < 0 || scoreA > 99 || scoreB > 99) {
      toast('Scores need to be whole numbers from 0 to 99.'); return;
    }
    if (scoreA === scoreB) { toast('A pickleball game can’t end in a tie — play one more point.'); return; }
    formatAction(async () => {
      btn.disabled = true;
      await api(`/api/crews/${crew.id}/format/matches/${encodeURIComponent(matchId)}/score`, {
        method: 'POST', body: { playerId: me.id, scoreA, scoreB },
      });
    }, 'Score in — PPI updated.');
  }));
  const swap = $('btn-format-swap');
  if (swap) swap.addEventListener('click', () => {
    const [matchId, outPlayerId] = $('format-swap-out').value.split(':');
    const inPlayerId = Number($('format-swap-in').value);
    formatAction(async () => {
      swap.disabled = true;
      await api(`/api/crews/${crew.id}/format/matches/${encodeURIComponent(matchId)}/swap`, {
        method: 'POST', body: { playerId: me.id, outPlayerId: Number(outPlayerId), inPlayerId },
      });
    }, 'Swap made.');
  });
}

function renderSesh() {
  const card = $('sesh-card');
  if (!card) return;
  const crew = currentCrew();
  const sa = crewDetail && crewDetail.seshAwards;
  if (!crew || !crewDetail || crewDetail.crew.id !== crew.id || crewDetail.crew.kind !== 'sesh' || !sa) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const ended = !!crewDetail.crew.isOver;
  $('sesh-sub').textContent = ended
    ? `This sesh is over — final stats from ${sa.games} game${sa.games === 1 ? '' : 's'}. It comes off your page on its own 24 hours after play ended.`
    : `${sa.games} game${sa.games === 1 ? '' : 's'} so far — the breakdown updates as you play.`;
  if (!sa.games) {
    $('sesh-awards').innerHTML = crewDetail.formatSesh
      ? '<p class="muted">No scores yet — the breakdown starts taking shape when the first court finishes.</p>'
      : '<p class="muted">No games yet — log the first one and the breakdown starts taking shape.</p>';
  } else {
    const lines = [];
    if (sa.pimp) lines.push(`<div class="award-line"><span class="award-tag">🏆 Pickle P.I.M.P.</span>${whoHtml(sa.pimp.playerId, sa.pimp.name)}<span class="surge-net-sm">+${fmt(sa.pimp.net)}</span></div>`);
    if (sa.winner) lines.push(`<div class="award-line"><span class="award-tag">🏆 The Big Dill</span>${whoHtml(sa.winner.playerId, sa.winner.name)}<span class="muted small">${sa.winner.count} win${sa.winner.count === 1 ? '' : 's'}</span></div>`);
    if (sa.limp) lines.push(`<div class="award-line"><span class="award-tag">🥒 L.I.M.P. Pickle</span>${whoHtml(sa.limp.playerId, sa.limp.name)}<span class="muted small">${sa.limp.count} loss${sa.limp.count === 1 ? '' : 'es'}</span></div>`);
    if (sa.almost) lines.push(`<div class="award-line"><span class="award-tag">🥒 One Pickle Short</span>${whoHtml(sa.almost.playerId, sa.almost.name)}<span class="muted small">${sa.almost.count} close loss${sa.almost.count === 1 ? '' : 'es'}</span></div>`);
    for (const pk of sa.pickles) {
      lines.push(`<div class="award-line"><span class="award-tag">🥒 Pickled</span><span>${whoHtml(pk.a1, pk.a1Name)} &amp; ${whoHtml(pk.a2, pk.a2Name)} shut out ${whoHtml(pk.b1, pk.b1Name)} &amp; ${whoHtml(pk.b2, pk.b2Name)} ${pk.scoreA}–${pk.scoreB}</span></div>`);
    }
    $('sesh-awards').innerHTML = lines.join('');
  }
  $('btn-remove-sesh').classList.toggle('hidden', !ended);
}

/* Open-play crew sesh: the crew is right there in Quick Add — tap a
   name to put them in the sesh, no searching for your own regulars.
   (Format seshes get the same crew as the who's-here checklist.) */
function renderSourceCrewAdd() {
  const box = $('source-crew-add');
  if (!box) return;
  const crew = currentCrew();
  const source = crewDetail && crew && crewDetail.crew.id === crew.id ? crewDetail.sourceCrew : null;
  const inSesh = new Set(((crewDetail && crewDetail.roster) || []).map(x => x.id));
  const rest = ((source && source.members) || []).filter(x => x && !inSesh.has(x.id));
  if (!crew || !crewDetail || crew.kind !== 'sesh' || crew.isOver || crewDetail.formatSesh || !source || !rest.length) {
    box.classList.add('hidden'); box.innerHTML = ''; return;
  }
  box.classList.remove('hidden');
  box.innerHTML = `<h3>From ${esc(source.name)} — tap who's here</h3>
    <div class="crew-add-chips">${rest.map(x =>
      `<button class="crew-add-chip" type="button" data-source-crew-add="${esc(x.id)}">${fmtAvatar(x)}<span>+ ${esc(x.name || 'Player')}</span></button>`).join('')}</div>`;
  box.querySelectorAll('[data-source-crew-add]').forEach(btn => btn.addEventListener('click', async () => {
    const player = rest.find(x => String(x.id) === btn.dataset.sourceCrewAdd);
    if (!player) return;
    btn.disabled = true;
    try {
      await api(`/api/crews/${crew.id}/add-member`, { method: 'POST', body: { playerId: me.id, memberId: player.id } });
      await refreshAll(); // chip gone, player on the sesh roster
      $('ms-msg').textContent = `${player.name} is in the sesh.`;
    } catch (e) { $('ms-msg').textContent = e.message; btn.disabled = false; }
  }));
}

/* Rep this crew on my card — regular crews only, three max. The
   server is the referee; the full-card note here just says it first. */
function renderCrewRep() {
  const wrap = $('crew-rep-wrap');
  const crew = currentCrew();
  if (!wrap || !crew || !crewDetail || crewDetail.crew.id !== crew.id || crew.kind === 'sesh') {
    if (wrap) wrap.classList.add('hidden');
    return;
  }
  const repped = (me && me.reppedCrews) || [];
  const on = repped.some(c => c.id === crew.id);
  wrap.classList.remove('hidden');
  const box = $('crew-rep');
  box.checked = on;
  box.disabled = false;
  $('crew-rep-label').textContent = `Rep this crew on my card (${repped.length}/3)`;
  $('crew-rep-msg').textContent = !on && repped.length >= 3
    ? 'Your card already reps 3 crews — unselect one first, then rep this one.'
    : (on ? 'Showing under Crews Reppin on your player card.' : 'Up to three crews show under Crews Reppin on your player card.');
}

async function saveCrewRep(checkbox) {
  const crew = currentCrew();
  if (!crew) return;
  const wanted = checkbox.checked;
  checkbox.disabled = true;
  try {
    const data = await api(`/api/crews/${crew.id}/rep`, {
      method: 'POST', body: { playerId: me.id, repped: wanted },
    });
    me = data.player;
    if (data.crews) myCrews = data.crews;
    renderHome(); // the card behind this page is already right
  } catch (e) {
    toast(e.message);
    $('crew-rep-msg').textContent = e.message;
    checkbox.checked = !wanted;
    checkbox.disabled = false;
    return;
  }
  renderCrewRep();
}

/* Admin controls (Larry, Dec 11, 2026): one collapsed dropdown, only
   ever rendered for an admin/co-admin (the organizer for a sesh) —
   the server sends no admin block to anybody else and re-checks every
   action. Janitor, not gatekeeper: no approving members, no editing
   ratings, no deleting games, and any member can still invite. */
let crewAdminOpen = false;
let sessionAdminOpen = false;

async function crewAdminAction(work, success) {
  try {
    await work();
    await refreshAll();
    if (success) toast(success);
  } catch (e) { toast(e.message); renderCrewAdmin(); }
}

function renderCrewAdmin() {
  const wrap = $('crew-admin');
  if (!wrap) return;
  const crew = currentCrew();
  const a = crewDetail && crew && crewDetail.crew.id === crew.id ? crewDetail.admin : null;
  if (!a) { wrap.innerHTML = ''; return; }
  const isSesh = crew.kind === 'sesh';
  const isAdmin = a.role === 'admin';
  const coIds = new Set(a.coAdminIds || []);
  const roster = [...(crewDetail.roster || [])].sort((x, y) =>
    (x.id === a.adminPlayerId ? 0 : coIds.has(x.id) ? 1 : 2) -
    (y.id === a.adminPlayerId ? 0 : coIds.has(y.id) ? 1 : 2) ||
    String(x.name).localeCompare(String(y.name)));
  const roleOf = (p) => p.id === a.adminPlayerId ? (isSesh ? 'Organizer' : 'Admin')
    : coIds.has(p.id) ? 'Co-admin' : '';
  const people = a.sessionToken
    ? `<p class="muted small">Sign-ups and the waitlist live on the invite page, so a spot you free moves the line up.</p>
       <button class="btn" type="button" id="admin-manage-signups">Manage sign-ups &amp; waitlist</button>`
    : roster.map(p => {
      const actions = [];
      if (!isSesh && isAdmin && p.id !== a.adminPlayerId) {
        actions.push(`<button class="btn admin-small" type="button" data-admin-co="${esc(p.id)}" data-on="${coIds.has(p.id) ? '0' : '1'}">${coIds.has(p.id) ? 'Remove co-admin' : 'Make co-admin'}</button>`);
      }
      if (p.id !== a.adminPlayerId && p.id !== me.id && (isAdmin || !coIds.has(p.id))) {
        actions.push(`<button class="btn admin-small admin-danger" type="button" data-admin-remove="${esc(p.id)}">Remove</button>`);
      }
      return `<div class="admin-row"><div class="admin-row-main">${fmtAvatar(p)}
        <span class="admin-name">${esc(p.name)}${p.id === me.id ? ' (you)' : ''}</span>
        ${roleOf(p) ? `<span class="admin-role">${esc(roleOf(p))}</span>` : ''}</div>
        ${actions.length ? `<div class="admin-actions">${actions.join('')}</div>` : ''}</div>`;
    }).join('');
  const transferTargets = roster.filter(p => p.id !== a.adminPlayerId);
  wrap.innerHTML = `<div class="card admin-card">
    <details class="admin-dropdown" id="crew-admin-dropdown"${crewAdminOpen ? ' open' : ''}>
      <summary>⚙️ Admin <span class="admin-role">${isSesh ? 'Organizer' : isAdmin ? 'Admin' : 'Co-admin'}</span></summary>
      <p class="muted small">Tidy-up tools only. Any member can still invite people, and nobody here can approve members, edit a rating, or delete a game.</p>
      <label>${isSesh ? 'Sesh' : 'Crew'} name${isSesh ? '' : ' <span class="hint">(18 characters max)</span>'}
        <input id="admin-name" type="text" maxlength="${isSesh ? 48 : 18}" value="${esc(crew.name)}"></label>
      <button class="btn" type="button" id="admin-rename">Save name</button>
      <label class="kind-option admin-awards"><input id="admin-show-awards" type="checkbox"${crewDetail.crew.showAwards !== false ? ' checked' : ''}>
        <span>${isSesh ? 'Show awards for this sesh' : 'Show daily awards for this crew'}</span></label>
      ${a.canEditCourts ? `<label>Courts <span class="hint">(until Round 1 is drawn)</span>
        <input id="admin-courts" type="number" min="1" max="16" step="1" inputmode="numeric" value="${esc(a.courtCount)}"></label>
        <button class="btn" type="button" id="admin-save-courts">Save courts</button>` : ''}
      <h3 class="admin-heading">People</h3>
      ${people}
      ${!isSesh && isAdmin && transferTargets.length ? `<h3 class="admin-heading">Transfer crew</h3>
        <label>New admin <select id="admin-transfer-to">${transferTargets.map(p =>
          `<option value="${esc(p.id)}">${esc(p.name)}${coIds.has(p.id) ? ' (co-admin)' : ''}</option>`).join('')}</select></label>
        <button class="btn" type="button" id="admin-transfer">Transfer crew</button>
        <p class="muted small">You'll stay on as a co-admin.</p>` : ''}
      <h3 class="admin-heading">Invite code</h3>
      <p class="muted small">Current code <strong>${esc(crew.joinCode)}</strong>. Reset it if the link was forwarded too far — old links and QR codes stop working.</p>
      <button class="btn" type="button" id="admin-reset-code">Reset join code</button>
      ${isSesh && !crew.isOver ? `<h3 class="admin-heading">Wrap up</h3>
        <button class="btn" type="button" id="admin-end-sesh">This sesh is over</button>` : ''}
      ${isAdmin ? `<h3 class="admin-heading">Delete</h3>
        ${a.gameCount ? `<p class="muted small">Games are logged here, so this ${isSesh ? 'sesh' : 'crew'} is part of everybody's record and cannot be deleted.</p>`
          : `<button class="btn admin-danger" type="button" id="admin-delete">Delete ${isSesh ? 'sesh' : 'crew'}</button>`}` : ''}
      <p id="admin-msg" class="muted small"></p>
    </details></div>`;

  const details = $('crew-admin-dropdown');
  details.addEventListener('toggle', () => { crewAdminOpen = details.open; });
  $('admin-rename').addEventListener('click', () => crewAdminAction(async () => {
    await api(`/api/crews/${crew.id}/admin/rename`, {
      method: 'POST', body: { playerId: me.id, name: $('admin-name').value },
    });
  }, 'Name saved.'));
  $('admin-show-awards').addEventListener('change', (e) => saveAwardSetting('crew', e.target));
  const courts = $('admin-save-courts');
  if (courts) courts.addEventListener('click', () => crewAdminAction(async () => {
    await api(`/api/crews/${crew.id}/admin/courts`, {
      method: 'POST', body: { playerId: me.id, courtCount: Number($('admin-courts').value) },
    });
  }, 'Courts saved.'));
  const manage = $('admin-manage-signups');
  if (manage) manage.addEventListener('click', async () => { if (await openSession(a.sessionToken, 'crew')) { sessionAdminOpen = true; renderSession(); } });
  wrap.querySelectorAll('[data-admin-co]').forEach(btn => btn.addEventListener('click', () => {
    const p = roster.find(x => String(x.id) === btn.dataset.adminCo);
    const on = btn.dataset.on === '1';
    if (!on && !confirm(`Remove ${p.name} as co-admin? They stay in the crew.`)) return;
    crewAdminAction(async () => {
      await api(`/api/crews/${crew.id}/admin/co-admin`, {
        method: 'POST', body: { playerId: me.id, memberId: p.id, coAdmin: on },
      });
    }, on ? `${p.name} is a co-admin.` : `${p.name} is no longer a co-admin.`);
  }));
  wrap.querySelectorAll('[data-admin-remove]').forEach(btn => btn.addEventListener('click', () => {
    const p = roster.find(x => String(x.id) === btn.dataset.adminRemove);
    if (!confirm(`Remove ${p.name} from "${crew.name}"? Their games, PPI and history stay, and a current member's invite can bring them back.`)) return;
    crewAdminAction(async () => {
      await api(`/api/crews/${crew.id}/admin/remove-member`, {
        method: 'POST', body: { playerId: me.id, memberId: p.id },
      });
    }, `${p.name} removed.`);
  }));
  const transfer = $('admin-transfer');
  if (transfer) transfer.addEventListener('click', () => {
    const p = roster.find(x => String(x.id) === $('admin-transfer-to').value);
    if (!p || !confirm(`Transfer "${crew.name}" to ${p.name}? They become the admin and you stay on as a co-admin.`)) return;
    crewAdminAction(async () => {
      await api(`/api/crews/${crew.id}/admin/transfer`, {
        method: 'POST', body: { playerId: me.id, memberId: p.id },
      });
    }, `${p.name} is the crew admin now.`);
  });
  $('admin-reset-code').addEventListener('click', () => {
    if (!confirm('Reset the join code? Every invite link and QR code already shared stops working. Current members are untouched.')) return;
    crewAdminAction(async () => {
      await api(`/api/crews/${crew.id}/admin/reset-join-code`, {
        method: 'POST', body: { playerId: me.id },
      });
    }, 'New join code is live — old links are dead.');
  });
  const end = $('admin-end-sesh');
  if (end) end.addEventListener('click', () => {
    if (!confirm(`This sesh is over? "${crew.name}" locks with the final stats and no more games can be logged in it. It comes off everybody's page 24 hours from now.`)) return;
    crewAdminAction(async () => {
      await api(`/api/crews/${crew.id}/end`, { method: 'POST', body: { playerId: me.id } });
    }, 'Sesh ended — final stats locked in.');
  });
  const del = $('admin-delete');
  if (del) del.addEventListener('click', async () => {
    if (!confirm(`Delete "${crew.name}" for everyone? This only works while no games have been logged in it.`)) return;
    try {
      await api(`/api/crews/${crew.id}`, { method: 'DELETE', body: { playerId: me.id } });
      toast(`"${crew.name}" is deleted.`);
      crewScreen = 'menu'; crewAdminOpen = false;
      await refreshAll();
      window.scrollTo({ top: 0 });
    } catch (e) { toast(e.message); }
  });
}

/* Crew/sesh roster dropdown (Larry, Dec 11, 2026): collapsed by
   default so a big crew doesn't bury the rest of the page, with the
   total still on the tab — "Crew roster (24)". This is only the
   standing roster card: a format sesh's who's-here checklist and a
   scheduled sesh's confirmed/waitlist stay visible where they are. */
function setRosterOpen(open) {
  const body = $('roster-body');
  if (!body) return;
  body.classList.toggle('hidden', !open);
  $('roster-chev').textContent = open ? '▾' : '▸';
  $('roster-toggle').setAttribute('aria-expanded', String(!!open));
}

function renderCrew() {
  const mq = $('ms-query'); if (mq) { mq.value = ''; $('ms-results').innerHTML = ''; $('ms-msg').textContent = ''; }
  renderMyCrews();
  const crew = currentCrew();
  if (!crew || !crewDetail) {
    $('btn-leave-crew').classList.add('hidden');
    $('invite-crew-name').textContent = 'a crew';
    rosterCrewId = null; setRosterOpen(false);
    $('roster-title').textContent = 'Crew roster';
    $('roster').innerHTML = '<p class="muted">You haven\'t joined a crew yet — add one from the crew menu.</p>';
    $('activity').innerHTML = '';
    $('btn-create-crew-sesh').classList.add('hidden');
    renderCrewRep();
    renderSourceCrewAdd();
    renderFormatSesh();
    renderSesh();
    renderSurge();
    renderPickles();
    renderGherkins();
    renderWinners();
    renderAlmost();
    renderAwards();
    renderAwardSettings();
    renderCrewAdmin();
    renderCrewScreen();
    return;
  }
  $('crew-detail-name').textContent = `${crew.kind === 'sesh' ? '⚡' : '👥'} ${crew.name}`;
  $('crew-detail-meta').textContent =
    `${crewDetail.roster.length} player${crewDetail.roster.length === 1 ? '' : 's'}` +
    (crew.kind === 'sesh' ? (crew.isOver ? ' • over • final stats' : ' • live') : '') +
    ((crewDetail.sourceCrew && crewDetail.sourceCrew.name) || crew.sourceCrewName
      ? ` • part of ${(crewDetail.sourceCrew && crewDetail.sourceCrew.name) || crew.sourceCrewName}` : '') +
    (crew.createdBy === (me && me.id) ? ' • you started it' : '') +
    ` • join code ${crew.joinCode}`;
  $('btn-log-this-crew').classList.toggle('hidden',
    !!crewDetail.formatSesh || (crew.kind === 'sesh' && crew.seshStatus !== 'live'));
  // A standing crew's own door into Create a sesh, crew already picked.
  $('btn-create-crew-sesh').classList.toggle('hidden', crew.kind === 'sesh');
  renderCrewRep();
  renderSourceCrewAdd();
  renderFormatSesh();
  renderSesh();
  renderSurge();
  renderPickles();
  renderGherkins();
  renderWinners();
  renderAlmost();
  renderAwards();
  renderAwardSettings();
  renderCrewAdmin();
  $('invite-crew-name').textContent = crew.name;
  const leaveBtn = $('btn-leave-crew');
  leaveBtn.textContent = `Leave "${crew.name}"`;
  leaveBtn.classList.remove('hidden');
  $('invite-code').textContent = crew.joinCode;
  $('invite-qr').src = `/api/qr?text=${encodeURIComponent(joinUrl(crew.joinCode))}`;
  if (rosterCrewId !== crew.id) { rosterCrewId = crew.id; setRosterOpen(false); }
  $('roster-title').textContent = `${crew.kind === 'sesh' ? 'Sesh' : 'Crew'} roster (${crewDetail.roster.length})`;
  const wrap = $('roster');
  wrap.innerHTML = '';
  if (!crewDetail.roster.length) {
    wrap.innerHTML = '<p class="muted">Nobody here yet — share the invite above to get the pilot going.</p>';
  }
  for (const p of crewDetail.roster) {
    const row = document.createElement('div');
    row.className = 'roster-row tappable';
    row.innerHTML = `
      ${avatarHtml(p)}
      <div class="roster-info">
        <div class="roster-name">${p.name}${p.id === me.id ? ' (you)' : ''}</div>
        <div class="muted small">Rating ${fmt(p.officialDupr)} • ${p.gamesPlayed} games ${p.checkedInToday ? '• <span class="checkedin">CHECKED IN TODAY</span>' : ''}</div>
      </div>
      <div>
        <div class="roster-ppbr">${fmt(p.ppbr)}</div>
        <div class="small" style="text-align:right">7d ${trendHtml(p.trend7)} · 14d ${trendHtml(p.trend14)}</div>
      </div>
      ${beltMiniHtml(p)}
      <div class="chev">›</div>`;
    row.onclick = () => openPlayer(p.id, p);
    wrap.appendChild(row);
  }
  const act = $('activity');
  act.innerHTML = crewDetail.activity.length
    ? crewDetail.activity.map(a => `<div class="activity-row">${a.detail}<div class="game-meta">${new Date(a.createdAt).toLocaleString()}</div></div>`).join('')
    : '<p class="muted">No activity yet.</p>';
  renderCrewScreen();
}

/* ---- Viewing another crew member's card (read-only) ---- */
async function openPlayer(id, hint, fromView) {
  if (me && id === me.id) { switchView('home'); return; }
  playerBackView = fromView || 'crew';
  if (hint) renderPlayerView(hint, null, null);
  switchView('player');
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === playerBackView));
  try {
    const d = await api(`/api/players/${id}`);
    const g = await api(`/api/players/${id}/games`);
    renderPlayerView(d.player, g.games, d.crews);
  } catch (e) { toast(e.message); }
}

function renderPlayerView(p, games, crews) {
  $('pv-avatar').innerHTML = p.photo
    ? `<img src="${p.photo}" alt="">`
    : `<span class="initials">${initials(p.name)}</span>`;
  $('pv-name').textContent = p.name;
  $('pv-meta').textContent = `Joined ${fmtDate(p.createdAt)}`;
  renderReppin($('pv-reppin'), p);
  $('pv-belt').innerHTML = beltBadgeHtml(p);
  $('pv-ppbr').textContent = fmt(p.ppbr);
  $('pv-dupr').textContent = fmt(p.officialDupr);
  $('pv-rating-date').textContent = ratingDateText(p);
  $('pv-trend7').innerHTML = trendHtml(p.trend7);
  $('pv-trend14').innerHTML = trendHtml(p.trend14);
  const s = p.stats;
  if (s) {
    $('pv-stat-record').textContent = s.games ? `${s.wins}–${s.losses}` : '—';
    $('pv-stat-winpct').textContent = s.games ? s.winPct.toFixed(3).replace(/^0(?=\.)/, '') : '—';
    $('pv-stat-streak').textContent = s.streak ? `${s.streak.type}${s.streak.count}` : '—';
    $('pv-stat-diff').textContent = s.games ? `${s.avgPointDiff > 0 ? '+' : ''}${s.avgPointDiff.toFixed(1)}` : '—';
    $('pv-stat-dogs').textContent = s.games ? s.underdogWins : '—';
    $('pv-stat-pickles').textContent = s.games ? `${s.picklesDealt}–${s.picklesEaten}` : '—';
    const bp = s.bestPartner;
    if (bp && bp.wins > 0) {
      $('pv-stat-partner').innerHTML = `Best partner: <strong>${bp.name}</strong> — ${bp.wins}–${bp.games - bp.wins} together`;
      $('pv-stat-partner-row').classList.remove('hidden');
    } else {
      $('pv-stat-partner-row').classList.add('hidden');
    }
  }
  const addWrap = $('pv-add');
  if (addWrap) {
    addWrap.innerHTML = '';
    if (me && crews && p.id !== me.id) {
      const theirIds = new Set(crews.map(c => c.id));
      const mine = (myCrews || []).filter(c => !theirIds.has(c.id) && (c.kind !== 'sesh' || c.seshStatus === 'live'));
      if (mine.length) {
        const title = document.createElement('p');
        title.className = 'muted small';
        title.textContent = `Add ${p.firstName} to one of your crews:`;
        addWrap.appendChild(title);
        const row = document.createElement('div');
        row.className = 'row gap';
        for (const c of mine) {
          const b = document.createElement('button');
          b.className = 'btn';
          b.textContent = `Add to ${c.name}`;
          b.addEventListener('click', async () => {
            b.disabled = true;
            try {
              const d = await api(`/api/crews/${c.id}/add-member`, { method: 'POST', body: { playerId: me.id, memberId: p.id } });
              toast(d.alreadyMember ? `${p.firstName} is already in ${c.name}.` : `${p.firstName} added to ${c.name}!`);
              openPlayer(p.id, null, playerBackView);
            } catch (e) { toast(e.message); b.disabled = false; }
          });
          row.appendChild(b);
        }
        addWrap.appendChild(row);
      }
    }
  }
  if (games) {
    $('pv-games-title').textContent = `${p.firstName}'s games`;
    const wrap = $('pv-games');
    wrap.innerHTML = '';
    if (!games.length) {
      wrap.innerHTML = '<p class="muted">No games yet.</p>';
      return;
    }
    for (const g of games) {
      const div = document.createElement('div');
      div.className = 'game-row';
      const delta = g.myDelta !== null && g.status === 'counted'
        ? ` • <span class="${g.myDelta >= 0 ? 'up' : 'down'}">${g.myDelta >= 0 ? '+' : ''}${fmt(g.myDelta)} PPI</span>`
        : '';
      div.innerHTML = `
        <div class="game-teams">${g.teamA.join(' & ')} <span class="muted">vs</span> ${g.teamB.join(' & ')} — ${g.scoreA}–${g.scoreB}
          <span class="badge ${g.status}">${g.status === 'counted' ? 'Counts' : 'Voided'}</span></div>
        <div class="game-meta">${new Date(g.createdAt).toLocaleString()}${delta}${g.status === 'voided' ? ` • Voided by ${g.voidedByName || 'a player'} — ratings reversed` : ''}</div>`;
      wrap.appendChild(div);
    }
  }
}

async function joinCrew(code, silent = false) {
  try {
    const data = await api('/api/crews/join', { method: 'POST', body: { playerId: me.id, code } });
    if (!silent) toast(data.alreadyMember ? `You're already in ${data.crew.name}.` : `Welcome to ${data.crew.name}! You're in — no approval needed.`);
    const d = await api(`/api/players/${me.id}`);
    myCrews = d.crews; mySeshSessions = d.seshSessions || [];
    selectedCrewId = data.crew.id;
    localStorage.setItem('ppbr_crew_id', String(data.crew.id));
    joinedCrewId = data.crew.id;
    return true;
  } catch (e) {
    if (!silent) toast(e.message);
    return false;
  }
}

/* ================= ACTIONS ================= */

async function submitGame() {
  const err = $('log-error');
  err.classList.add('hidden');
  if (!logContext) { backToLogPicker(); return; }
  const isQuick = logContext.type === 'quick';
  const sel = isQuick ? qPicks : picks;
  if (!isQuick && !currentCrew()) { err.textContent = 'Join a crew first (Crew tab).'; err.classList.remove('hidden'); return; }
  if (!sel.partner || sel.opps.length !== 2) {
    err.textContent = 'Pick your partner and both opponents first.';
    err.classList.remove('hidden'); return;
  }
  const sm = Number($('score-us').textContent), so = Number($('score-them').textContent);
  if (sm === so) {
    err.textContent = "A pickleball game can't end in a tie — fix the score before submitting.";
    err.classList.remove('hidden'); return;
  }
  if (sm === 0 && so === 0) {
    err.textContent = 'Enter the score first.';
    err.classList.remove('hidden'); return;
  }
  await postGame({
    ...(isQuick ? {} : { crewId: currentCrew().id }),
    submittedBy: me.id,
    partnerId: sel.partner, opp1Id: sel.opps[0], opp2Id: sel.opps[1],
    scoreMine: sm, scoreOpp: so,
  });
}

async function postGame(payload) {
  const err = $('log-error');
  try {
    const data = await api('/api/games', { method: 'POST', body: payload });
    const moves = data.players.map(p => `${p.firstName} → ${fmt(p.ppbr)}`).join(' • ');
    const done = $('log-done');
    done.textContent = !payload.crewId
      ? `Quick game counted! ${payload.scoreMine}–${payload.scoreOpp}. New PPIs: ${moves}. Anyone in the game can veto it within 24 hours.`
      : `Game counted! ${payload.scoreMine}–${payload.scoreOpp}. New PPIs: ${moves}. Anyone in the game can veto it within 24 hours.`;
    done.classList.remove('hidden');
    picks = { partner: null, opps: [] };
    qPicks = { partner: null, opps: [] };
    $('score-us').textContent = '11';
    $('score-them').textContent = '11';
    await refreshAll();
  } catch (e) {
    if (e.data && e.data.code === 'POSSIBLE_DUPLICATE_GAME') {
      pendingDuplicateGame = payload;
      const g = e.data.existingGame;
      $('duplicate-game-detail').textContent = g
        ? `${g.teamA.join(' & ')} vs ${g.teamB.join(' & ')} — ${g.scoreA}–${g.scoreB}. Logged ${new Date(g.createdAt).toLocaleString()}${g.submittedByName ? ` by ${g.submittedByName}` : ''}.`
        : '';
      $('duplicate-game-modal').classList.remove('hidden');
      return;
    }
    err.textContent = e.message;
    err.classList.remove('hidden');
  }
}

/* ---- Add from your other crews: live name search + one-tap add ---- */
let msResults = [];
let msTimer = null;

/* ================= PLAYERS TAB (directory + general invite) ================= */

let dirTimer = null;
async function renderDirectory() {
  if (!me) return;
  const url = `${location.origin}/join`;
  const qr = $('dir-invite-qr');
  const qrSrc = `/api/qr?text=${encodeURIComponent(url)}`;
  if (qr && qr.getAttribute('src') !== qrSrc) qr.src = qrSrc;
  const link = $('dir-invite-link'); if (link) link.textContent = url;
  const q = ($('dir-query') ? $('dir-query').value : '').trim();
  const box = $('dir-results'); if (!box) return;
  box.innerHTML = '';
  if (!q) {
    // Search-only: nobody is listed until you start typing a name.
    $('dir-msg').textContent = 'Type a name above to search everyone in PPI.';
    return;
  }
  let results = [];
  try {
    const d = await api(`/api/players/directory?by=${me.id}&q=${encodeURIComponent(q)}`);
    results = d.results || [];
  } catch { results = []; }
  if (!results.length) {
    $('dir-msg').textContent = `No players match "${q}".`;
    return;
  }
  $('dir-msg').textContent = '';
  for (const p of results) {
    const row = document.createElement('div');
    row.className = 'roster-row ms-row';
    row.innerHTML = `
      ${avatarHtml(p)}
      <div class="roster-info">
        <div class="roster-name">${p.name}${p.id === me.id ? ' (you)' : ''}</div>
        <div class="muted small">PPI ${fmt(p.ppbr)} • ${p.gamesPlayed} game${p.gamesPlayed === 1 ? '' : 's'}${p.crews && p.crews.length ? ` • ${p.crews.join(', ')}` : ' • no crew yet'}</div>
      </div>
      ${beltMiniHtml(p)}`;
    row.addEventListener('click', () => openPlayer(p.id, p, 'players'));
    box.appendChild(row);
  }
}

function renderMemberSearch() {
  const box = $('ms-results');
  if (!box) return;
  box.innerHTML = '';
  const inCrew = new Set(((crewDetail && crewDetail.roster) || []).map(p => p.id));
  for (const p of msResults) {
    const row = document.createElement('div');
    row.className = 'roster-row ms-row';
    const already = inCrew.has(p.id);
    row.innerHTML = `
      ${avatarHtml(p)}
      <div class="roster-info">
        <div class="roster-name">${p.name}${p.id === me.id ? ' (you)' : ''}</div>
        <div class="muted small">PPI ${fmt(p.ppbr)} • ${p.crews && p.crews.length ? p.crews.join(', ') : 'no crew yet'}</div>
      </div>
      ${already ? '<div class="ms-in">In this crew \u2713</div>' : `<button class="btn ms-add">Add</button>`}`;
    if (!already) {
      row.querySelector('.ms-add').addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true; btn.textContent = 'Adding\u2026';
        try {
          await api(`/api/crews/${currentCrew().id}/add-member`, { method: 'POST', body: { playerId: me.id, memberId: p.id } });
          $('ms-msg').textContent = `${p.name} added to ${currentCrew().name}.`;
          await refreshAll();
          renderMemberSearch();
        } catch (e) { $('ms-msg').textContent = e.message; btn.disabled = false; btn.textContent = 'Add'; }
      });
    }
    box.appendChild(row);
  }
}

async function runMemberSearch() {
  const q = $('ms-query').value.trim();
  const msg = $('ms-msg');
  if (!q) { msResults = []; renderMemberSearch(); msg.textContent = ''; return; }
  try {
    const data = await api(`/api/players/search?by=${me.id}&q=${encodeURIComponent(q)}`);
    msResults = data.results || [];
    renderMemberSearch();
    msg.textContent = msResults.length ? '' : 'No PPI player matches that name \u2014 if they don\'t have a card yet, send them the invite link below and they\'ll show up here as soon as they sign up.';
  } catch (e) { msg.textContent = e.message; }
}

async function shareText(text, url) {
  if (navigator.share) {
    try { await navigator.share({ title: 'PPI', text, url }); return; }
    catch { /* user cancelled or share failed — fall through to copy */ }
  }
  try {
    await navigator.clipboard.writeText(url ? `${text} ${url}` : text);
    toast('Copied — paste it anywhere to share.');
  } catch { toast('Copy this: ' + (url || text)); }
}

/* Share a link ALONE — no title, no text (Larry, Dec 10, 2026): a sesh
   invite should land in a text thread as just the preview picture, not
   a message plus a link. iMessage may still show a small title/domain
   under the image, and Android/other apps vary. */
async function shareUrlOnly(url) {
  if (navigator.share) {
    try { await navigator.share({ url }); return; }
    catch (e) {
      if (e && e.name === 'AbortError') return; // they changed their mind
      /* share failed — fall through to copy */
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Invite link copied.');
  } catch { toast('Copy this: ' + url); }
}

/* ================= SCHEDULED SESH SIGN-UP =================
 * Create a sesh for later, share /sesh/:token, first come first served with a
 * waitlist. Spots are REAL-TIME: every open fetches fresh, the open
 * session view polls every 10s and refreshes on focus/visibility, and
 * polling stops the moment the view is left (see switchView). A poll
 * never re-renders under an open modal or a request in flight, and an
 * unchanged session isn't re-rendered at all. Opening an invite link
 * is a preview only — nobody is ever auto-joined. */

/* Home/Upcoming only ever shows a sesh that is still on (Larry,
   Dec 10, 2026): not cancelled, scheduled end time not reached, and
   not started-then-ended early. The server already excludes these;
   this client check covers time passing while the app sits open.
   endsAt is UTC, so the comparison is timezone-proof. */
function isUpcomingSession(s) {
  if (!s || s.cancelledAt || s.startedEndedAt || s.myStatus === 'declined' || s.isOver) return false;
  if (s.seshStatus === 'live') return true; // incl. format rounds running past the scheduled end
  return new Date(s.endsAt).getTime() > Date.now();
}

async function loadMySessions() {
  if (!me) { mySessions = []; return; }
  try {
    const d = await api(`/api/players/${me.id}/sessions`);
    mySessions = (d.sessions || []).filter(isUpcomingSession);
  } catch { mySessions = mySessions.filter(isUpcomingSession); /* Home must never break on this */ }
}

function sessTz(s) {
  if (!s || !s.timezone) return undefined;
  try { new Intl.DateTimeFormat('en-US', { timeZone: s.timezone }); return s.timezone; }
  catch { return undefined; }
}
function tzPart(date, tz, opts, type) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts })
    .formatToParts(date).find(x => x.type === type);
  return p ? p.value : '';
}
function dayKeyInTz(date, tz) {
  const o = { year: 'numeric', month: '2-digit', day: '2-digit' };
  return `${tzPart(date, tz, o, 'year')}-${tzPart(date, tz, o, 'month')}-${tzPart(date, tz, o, 'day')}`;
}
function sessDateLabel(date, tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'short', day: 'numeric' }).format(date);
}
function sessTimeParts(date, tz) {
  const o = { hour: 'numeric', minute: '2-digit', hour12: true };
  return { time: `${tzPart(date, tz, o, 'hour')}:${tzPart(date, tz, o, 'minute')}`, period: tzPart(date, tz, o, 'dayPeriod') };
}
/* "Thursday, Dec 17 · 5:00–7:00 AM" — always in the session's timezone. */
function fmtSessionWhen(s) {
  const tz = sessTz(s);
  const a = new Date(s.startsAt), b = new Date(s.endsAt);
  const ta = sessTimeParts(a, tz), tb = sessTimeParts(b, tz);
  if (dayKeyInTz(a, tz) !== dayKeyInTz(b, tz)) {
    return `${sessDateLabel(a, tz)} · ${ta.time} ${ta.period} – ${sessDateLabel(b, tz)} · ${tb.time} ${tb.period}`;
  }
  const range = ta.period === tb.period
    ? `${ta.time}–${tb.time} ${tb.period}`
    : `${ta.time} ${ta.period}–${tb.time} ${tb.period}`;
  return `${sessDateLabel(a, tz)} · ${range}`;
}
/* "⚡ Sesh will go live one hour before it begins — 4:00 AM." (Larry,
   Dec 10, 2026.) The actual go-live time, in the session's timezone;
   the weekday rides along only when go-live lands on the day before
   (a 12:30 AM sesh goes live at 11:30 PM the night before). */
function sessGoLiveLine(s) {
  const tz = sessTz(s);
  const start = new Date(s.startsAt);
  const live = new Date(start.getTime() - 60 * 60 * 1000);
  const t = sessTimeParts(live, tz);
  const day = dayKeyInTz(live, tz) === dayKeyInTz(start, tz)
    ? '' : `${tzPart(live, tz, { weekday: 'long' }, 'weekday')} `;
  return `⚡ Sesh will go live one hour before it begins — ${day}${t.time} ${t.period}.`;
}
function isSessionGameDay(s) {
  const tz = sessTz(s);
  const today = dayKeyInTz(new Date(), tz);
  return today >= dayKeyInTz(new Date(s.startsAt), tz) && today <= dayKeyInTz(new Date(s.endsAt), tz);
}
function sessDayLine(s) {
  const tz = sessTz(s);
  const a = new Date(s.startsAt);
  if (dayKeyInTz(new Date(), tz) === dayKeyInTz(a, tz)) return 'See you today.';
  const weekday = tzPart(a, tz, { weekday: 'long' }, 'weekday');
  const hour = Number(tzPart(a, tz, { hour: 'numeric', hourCycle: 'h23' }, 'hour'));
  return `See you ${weekday} ${hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'}.`;
}
function sessTitle(s) { return (s.title && s.title.trim()) || 'Pickup sesh'; }
function sessAvatarHtml(p, isYou) {
  if (p.photo) return `<img class="sess-avatar" src="${esc(p.photo)}" alt="">`;
  const alt = isYou ? ' you' : (p.id % 5 ? ` alt${p.id % 5}` : '');
  return `<div class="sess-avatar${alt}">${esc(initials(p.name || '?'))}</div>`;
}
function sessTile(p, waitlistPos) {
  const isYou = !!(me && p.id === me.id);
  const ppi = Number(p.ppbr).toFixed(3);
  const sub = isYou
    ? `<div class="sess-you-tag">You · ${ppi}</div>`
    : `<div class="sess-ppi">${waitlistPos ? `#${waitlistPos} · ` : ''}${ppi}</div>`;
  return `<div class="sess-player${isYou ? ' you' : ''}">${sessAvatarHtml(p, isYou)}
    <div class="sess-pname">${esc(p.firstName || (p.name || '').split(' ')[0])}</div>${sub}</div>`;
}
function sessWaitlistPos(s) {
  if (!me) return 0;
  const i = (s.waitlist || []).findIndex(p => p.id === me.id);
  return i < 0 ? 0 : i + 1;
}

/* ---- Under the player card: upcoming seshes like a calendar
   (Larry, Dec 11, 2026). Date block, time, title, crew, format,
   location, spots and your status; soonest first; a live sesh says
   so. Scope is the server's /sessions scope only -- in, waitlisted,
   hosting, or invited through your crew -- never anybody else's. ---- */
function fmtSessionTimeRange(s) {
  const tz = sessTz(s);
  const ta = sessTimeParts(new Date(s.startsAt), tz), tb = sessTimeParts(new Date(s.endsAt), tz);
  return ta.period === tb.period ? `${ta.time}–${tb.time} ${tb.period}` : `${ta.time} ${ta.period}–${tb.time} ${tb.period}`;
}
function renderUpcoming() {
  const card = $('upcoming-card');
  if (!card) return;
  mySessions = mySessions.filter(isUpcomingSession)
    .sort((x, y) => String(x.startsAt).localeCompare(String(y.startsAt)) || x.id - y.id);
  card.classList.remove('hidden');
  if (!mySessions.length) {
    $('upcoming-list').innerHTML = '<p class="upcoming-empty">No upcoming seshes — tap ⚡ Sesh below to start one.</p>';
    return;
  }
  $('upcoming-list').innerHTML = mySessions.map(s => {
    const tz = sessTz(s), start = new Date(s.startsAt);
    const live = s.seshStatus === 'live';
    const count = s.confirmedCount !== null && s.confirmedCount !== undefined ? s.confirmedCount : (s.confirmed || []).length;
    const status = s.isOrganizer ? 'Hosting'
      : s.myStatus === 'waitlisted' ? `Waitlist${sessWaitlistPos(s) ? ` #${sessWaitlistPos(s)}` : ''}`
      : s.myStatus === 'confirmed' ? "You're in"
      : 'Invited';
    const meta = [s.crew && s.crew.name ? `👥 ${s.crew.name}` : '', s.formatLabel || '', s.location || '']
      .filter(Boolean).join(' · ');
    return `<button class="upcoming-row${live ? ' live' : ''}" type="button" data-sesh-token="${esc(s.token)}">
      <span class="cal-date"><span class="cal-dow">${esc(tzPart(start, tz, { weekday: 'short' }, 'weekday'))}</span>
      <span class="cal-day">${esc(tzPart(start, tz, { day: 'numeric' }, 'day'))}</span>
      <span class="cal-mon">${esc(tzPart(start, tz, { month: 'short' }, 'month'))}</span></span>
      <span class="upcoming-main"><span class="upcoming-top"><span class="upcoming-time">${esc(fmtSessionTimeRange(s))}</span>${live ? '<span class="live-badge">● LIVE</span>' : ''}</span>
      <span class="upcoming-title">${esc(sessTitle(s))}</span>
      ${meta ? `<span class="upcoming-meta">${esc(meta)}</span>` : ''}</span>
      <span class="upcoming-side"><span class="upcoming-count">${count}/${s.spots}</span>
      <span class="upcoming-status" style="display:block">${esc(status)}</span></span></button>`;
  }).join('');
  $('upcoming-list').querySelectorAll('[data-sesh-token]').forEach(b =>
    b.addEventListener('click', () => openSession(b.dataset.seshToken, 'home')));
}

/* ---- Create a sesh: ONE door (Larry, Dec 11, 2026) ----
   "Let's keep crews as the place to curate your pickleball friends
   groups and make the sesh the organized game part." Wherever sesh
   creation starts — Home, the crew menu, or a crew's own page — it is
   this one flow: is it part of a crew, when, then the name, game type
   and the rest below. Start now makes the live sesh; Plan for later
   is the scheduled sign-up with its invite link. */
function myRegularCrews() {
  return myCrews.filter(c => c.kind !== 'sesh')
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}
function seshChoice(name, fallback) {
  const picked = document.querySelector(`input[name="${name}"]:checked`);
  return picked ? picked.value : fallback;
}
function setSeshChoice(name, value) {
  const radio = document.querySelector(`input[name="${name}"][value="${value}"]`);
  if (radio) radio.checked = true;
}

function updateCreateSeshForm() {
  const inCrew = seshChoice('sesh-in-crew', 'no') === 'yes';
  const later = seshChoice('sesh-when', 'now') === 'later';
  const format = selectedPlanFormat();
  const crews = myRegularCrews();
  $('sesh-crew-wrap').classList.toggle('hidden', !inCrew);
  $('sesh-crew-label').classList.toggle('hidden', !crews.length);
  $('sesh-crew-none').classList.toggle('hidden', !!crews.length);
  $('sesh-crew-help').textContent = !crews.length ? '' : later
    ? 'Everyone in the crew sees this sesh — first come, first in. Anyone outside the crew who joins the sesh is added to the crew too.'
    : 'Only you start in the sesh — your crew is listed ready to tap who’s here. Anyone outside the crew who joins the sesh is added to the crew too.';
  $('sesh-later-fields').classList.toggle('hidden', !later);
  /* One Courts input, never two: a format always needs it, and so
     does a planned sesh (the invite shows it) even for Open Play.
     Rounds and the podium belong to formats only. */
  $('plan-format-panel').classList.toggle('hidden', !later && format === 'open_play');
  $('plan-rounds-wrap').classList.toggle('hidden', format === 'open_play');
  $('plan-format-extra').classList.toggle('hidden', format === 'open_play');
  $('plan-format-note').textContent = formatNoteText(format);
  $('btn-create-session').textContent = later ? 'Create sesh & get invite link' : 'Start sesh';
}

function resetCreateSeshForm(crewId = null) {
  const crews = myRegularCrews();
  $('plan-crew').innerHTML = '<option value="">Pick a crew…</option>' +
    crews.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  const prefill = crewId && crews.some(c => c.id === crewId) ? crewId : null;
  setSeshChoice('sesh-in-crew', prefill ? 'yes' : 'no');
  $('plan-crew').value = prefill ? String(prefill) : '';
  setSeshChoice('sesh-when', 'now');
  for (const id of ['plan-title', 'plan-location', 'plan-note']) $(id).value = '';
  const d = new Date(); d.setDate(d.getDate() + 1); // tomorrow, local time
  const pad = (n) => String(n).padStart(2, '0');
  $('plan-date').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  $('plan-start').value = '05:00';
  $('plan-end').value = '07:00';
  $('plan-spots').value = '8';
  $('plan-courts').value = 'no';
  $('plan-court-count').value = '2';
  $('plan-rounds-target').value = '6';
  $('plan-show-podium').checked = true;
  $('sesh-show-awards').checked = true;
  setSeshChoice('plan-game-format', 'open_play');
  $('plan-error').classList.add('hidden');
  updateCreateSeshForm();
}

/* fromView: 'home' | 'crew'; crewId prefills Yes + that crew (a crew
   page's own button) and sends Back straight to that crew's page. */
function openCreateSesh(fromView = 'home', crewId = null) {
  seshBackView = fromView;
  seshBackCrewId = crewId;
  const crew = crewId ? myCrews.find(c => c.id === crewId) : null;
  $('btn-plan-back').textContent = crew ? `← Back to ${crew.name}`
    : fromView === 'crew' ? '← Back to my crews' : '← Back to my card';
  resetCreateSeshForm(crewId); // fresh every time, crew prefilled when asked
  switchView('plan');
}

function backFromCreateSesh() {
  if (seshBackCrewId && currentCrew() && currentCrew().id === seshBackCrewId && crewDetail) {
    crewScreen = 'detail';
    switchView('crew', { keepCrewScreen: true }); // back to that crew's own page
    return;
  }
  switchView(seshBackView);
}

function createSeshFail(msg) {
  const err = $('plan-error');
  err.textContent = msg;
  err.classList.remove('hidden');
  err.scrollIntoView({ block: 'center' });
}

/* The crew answer, checked once for both paths: Yes needs a crew the
   user is actually in (the server checks membership again). */
function selectedSeshCrewId() {
  if (seshChoice('sesh-in-crew', 'no') !== 'yes') return { ok: true, crewId: null };
  if (!myRegularCrews().length) {
    createSeshFail('You’re not in a crew yet — pick No and create the sesh on its own.');
    return { ok: false };
  }
  const crewId = $('plan-crew').value ? Number($('plan-crew').value) : null;
  if (!crewId) {
    createSeshFail('Pick which crew this sesh is part of.');
    return { ok: false };
  }
  return { ok: true, crewId };
}

/* Game type + courts/rounds/podium, validated the same way now and
   later. Courts is on screen (and checked) for a planned sesh or any
   format; starting Open Play now needs no court count. */
function seshFormatFields(later) {
  const gameFormat = selectedPlanFormat();
  const courtCount = Number($('plan-court-count').value);
  const roundsTarget = Number($('plan-rounds-target').value);
  if ((later || gameFormat !== 'open_play') &&
      (!Number.isInteger(courtCount) || courtCount < 1 || courtCount > 16)) {
    createSeshFail('Courts needs to be a whole number from 1 to 16.'); return null;
  }
  if (gameFormat === 'king_of_court' && courtCount < 2) {
    createSeshFail('King of the Court needs at least 2 courts.'); return null;
  }
  if (gameFormat !== 'open_play' && (!Number.isInteger(roundsTarget) || roundsTarget < 1 || roundsTarget > 20)) {
    createSeshFail('Rounds needs to be a whole number from 1 to 20.'); return null;
  }
  return {
    gameFormat,
    courtCount: later || gameFormat !== 'open_play' ? courtCount : 2,
    roundsTarget: gameFormat === 'open_play' ? 6 : roundsTarget,
    showPodium: gameFormat !== 'open_play' && $('plan-show-podium').checked,
    showAwards: $('sesh-show-awards').checked,
  };
}

async function submitCreateSesh() {
  $('plan-error').classList.add('hidden');
  const picked = selectedSeshCrewId();
  if (!picked.ok) return;
  if (seshChoice('sesh-when', 'now') === 'later') return createSession(picked.crewId);
  return createImmediateSesh(picked.crewId);
}

async function createImmediateSesh(crewId) {
  const fields = seshFormatFields(false);
  if (!fields) return;
  const btn = $('btn-create-session');
  btn.disabled = true;
  try {
    const data = await api('/api/crews', {
      method: 'POST',
      body: {
        playerId: me.id,
        kind: 'sesh',
        crewId,
        name: $('plan-title').value.trim(),
        ...fields,
      },
    });
    myCrews = data.crews;
    resetCreateSeshForm();
    toast(fields.gameFormat !== 'open_play'
      ? `Sesh started — "${data.crew.name}" is live. Tap who's here and start Round 1.`
      : crewId
        ? `Sesh started — "${data.crew.name}" is live. Tap who's here and start logging.`
        : `Sesh started — "${data.crew.name}" is live. Share its join code (${data.crew.joinCode}) with your group and start logging.`);
    // Straight to the sesh's own page: a format lands on who's here,
    // Open Play on the sesh page with the crew ready to tap in.
    if (await openCrewDetail(data.crew.id)) switchView('crew', { keepCrewScreen: true });
    else switchView('crew');
  } catch (e) { createSeshFail(e.message); }
  finally { btn.disabled = false; }
}

async function createSession(crewId) {
  const fail = createSeshFail;
  const date = $('plan-date').value, start = $('plan-start').value, end = $('plan-end').value;
  const location = $('plan-location').value.trim();
  const spots = Number($('plan-spots').value);
  if (!date || !start || !end) return fail('Pick a date and a start and end time.');
  if (!location) return fail('Where are you playing? Add a location.');
  // Date + time are the creator's local wall clock; this converts to UTC.
  const startsAt = new Date(`${date}T${start}`);
  const endsAt = new Date(`${date}T${end}`);
  if (isNaN(startsAt) || isNaN(endsAt)) return fail('That date or time doesn\'t look right.');
  if (endsAt <= startsAt) return fail('The end time needs to be after the start time.');
  if (startsAt.getTime() <= Date.now()) return fail('That start time has already passed — pick a time in the future.');
  if (!Number.isInteger(spots) || spots < 2 || spots > 64) return fail('Spots needs to be a whole number from 2 to 64.');
  const fields = seshFormatFields(true);
  if (!fields) return;
  const btn = $('btn-create-session');
  btn.disabled = true;
  try {
    const d = await api('/api/sessions', {
      method: 'POST',
      body: {
        playerId: me.id,
        title: $('plan-title').value.trim(),
        location,
        note: $('plan-note').value.trim(),
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        spots,
        courtsReserved: $('plan-courts').value === 'yes',
        ...fields,
        crewId,
      },
    });
    resetCreateSeshForm();
    await loadMySessions(); renderUpcoming();
    toast('Sesh created — share the invite link!');
    sessionBackView = seshBackView;
    displaySession(d.session);
  } catch (e) { fail(e.message); }
  finally { btn.disabled = false; }
}

/* ---- Live session view ---- */
async function fetchSession(token) {
  const d = await api(`/api/sessions/${encodeURIComponent(token)}${me ? `?playerId=${me.id}` : ''}`);
  return d.session;
}

async function openSession(token, fromView = 'home') {
  sessionAdminOpen = false; // collapsed every time a sesh opens
  sessionBackView = fromView;
  try {
    displaySession(await fetchSession(token)); // always fresh, never a snapshot
    return true;
  } catch (e) {
    currentSession = null;
    stopSessionPolling();
    $('session-wrap').innerHTML = `<div class="card sess-card">
      <div class="sess-eyebrow">Sesh invite</div>
      <div class="sess-title smaller">Couldn't find that sesh</div>
      <p class="muted">${esc(e.message || 'The link may be old or mistyped.')}</p>
      <button class="btn primary sess-btn" type="button" id="sess-error-home">${me ? 'Back to my card' : 'Go to PPI'}</button></div>`;
    switchView('session');
    $('sess-error-home').addEventListener('click', () => { if (me) switchView('home'); else showOnboarding(); });
    return false;
  }
}

function displaySession(s) {
  currentSession = s;
  const path = `/sesh/${encodeURIComponent(s.token)}`;
  if (location.pathname !== path) history.pushState(null, '', path);
  renderSession();
  switchView('session');
  startSessionPolling();
}

function startSessionPolling() {
  stopSessionPolling();
  sessionPollTimer = setInterval(refreshCurrentSession, 10000);
}
function stopSessionPolling() {
  if (sessionPollTimer) { clearInterval(sessionPollTimer); sessionPollTimer = null; }
}
async function refreshCurrentSession() {
  if (!currentSession || sessionBusy || document.hidden) return;
  if ($('view-session').classList.contains('hidden')) return;
  if (document.querySelector('.modal:not(.hidden)')) return; // never clobber a modal
  if (document.querySelector('#session-admin-dropdown[open]')) return; // never clobber admin typing
  const token = currentSession.token;
  let fresh;
  try { fresh = await fetchSession(token); } catch { return; } // keep showing the last good state
  if (!currentSession || currentSession.token !== token || sessionBusy) return;
  if ($('view-session').classList.contains('hidden') || document.querySelector('.modal:not(.hidden)')) return;
  const sig = (x) => JSON.stringify(x) + '|' + isSessionGameDay(x);
  if (sig(fresh) === sig(currentSession)) return;
  currentSession = fresh;
  renderSession();
}
window.addEventListener('focus', refreshCurrentSession);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshCurrentSession(); });

/* Planned-sesh organizer dropdown: edit before it starts, manage the
   roster/waitlist, cancel. Organizer only, collapsed by default. */
const localInputDate = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const localInputTime = (iso) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

function sessionAdminHtml(s, cancelled, ended, started) {
  if (!s.isOrganizer || cancelled || ended) return '';
  const row = (p, status, i, total) => {
    if (s.organizer && p.id === s.organizer.id) {
      return `<div class="admin-row"><div class="admin-row-main">${fmtAvatar(p)}
        <span class="admin-name">${esc(p.name)} (you)</span><span class="admin-role">Organizer</span></div></div>`;
    }
    const actions = status === 'waitlisted'
      ? `${i > 0 ? `<button class="btn admin-small" type="button" data-sess-admin="up" data-id="${esc(p.id)}">↑ Up</button>` : ''}
         ${i < total - 1 ? `<button class="btn admin-small" type="button" data-sess-admin="down" data-id="${esc(p.id)}">↓ Down</button>` : ''}`
      : ((s.waitlist || []).length
        ? `<button class="btn admin-small" type="button" data-sess-admin="to-waitlist" data-id="${esc(p.id)}">To waitlist</button>` : '');
    return `<div class="admin-row"><div class="admin-row-main">${fmtAvatar(p)}
      <span class="admin-name">${esc(p.name)}</span>
      ${status === 'waitlisted' ? `<span class="admin-role">#${i + 1} waiting</span>` : ''}</div>
      <div class="admin-actions">${actions}
      <button class="btn admin-small admin-danger" type="button" data-sess-admin="remove" data-id="${esc(p.id)}">Remove</button></div></div>`;
  };
  return `<details class="admin-dropdown" id="session-admin-dropdown"${sessionAdminOpen ? ' open' : ''}>
    <summary>⚙️ Admin <span class="admin-role">Organizer</span></summary>
    ${started
      ? '<p class="muted small">This sesh has started, so its time, place and spots are locked. You can still rename it, fix format scores, and end it on the sesh page.</p>'
      : `<label>Sesh name <input id="sess-admin-title" type="text" maxlength="100" value="${esc(s.title)}"></label>
    <label>Date <input id="sess-admin-date" type="date" value="${esc(localInputDate(s.startsAt))}"></label>
    <div class="plan-time-row">
      <label>Starts <input id="sess-admin-start" type="time" value="${esc(localInputTime(s.startsAt))}"></label>
      <label>Ends <input id="sess-admin-end" type="time" value="${esc(localInputTime(s.endsAt))}"></label>
    </div>
    <label>Location <input id="sess-admin-location" type="text" maxlength="160" value="${esc(s.location)}"></label>
    <div class="plan-time-row">
      <label>Spots <input id="sess-admin-spots" type="number" min="2" max="64" step="1" inputmode="numeric" value="${esc(s.spots)}"></label>
      <label>Courts <input id="sess-admin-court-count" type="number" min="1" max="16" step="1" inputmode="numeric" value="${esc(s.courtCount || 2)}"></label>
    </div>
    <label>Courts reserved? <select id="sess-admin-courts-reserved">
      <option value="no"${s.courtsReserved ? '' : ' selected'}>No</option>
      <option value="yes"${s.courtsReserved ? ' selected' : ''}>Yes</option></select></label>
    <label>Note <span class="hint">(optional)</span>
      <textarea id="sess-admin-note" rows="3" maxlength="1000">${esc(s.note || '')}</textarea></label>
    <button class="btn primary" type="button" id="sess-admin-save">Save sesh details</button>
    <p class="muted small">Adding spots moves the waitlist up right away. Spots cannot go below the players already confirmed.</p>`}
    <h3 class="admin-heading">People</h3>
    ${(s.confirmed || []).map((p, i) => row(p, 'confirmed', i, (s.confirmed || []).length)).join('')}
    ${(s.waitlist || []).length ? `<h3 class="admin-heading">Waitlist</h3>
      ${(s.waitlist || []).map((p, i) => row(p, 'waitlisted', i, (s.waitlist || []).length)).join('')}` : ''}
    ${started ? '' : `<h3 class="admin-heading">Cancel</h3>
      <button class="btn admin-danger" type="button" data-sess="cancel">Cancel sesh</button>`}
  </details>`;
}

function wireSessionAdmin(s) {
  const details = $('session-admin-dropdown');
  if (!details) return;
  details.addEventListener('toggle', () => { sessionAdminOpen = details.open; });
  const save = $('sess-admin-save');
  if (save) save.addEventListener('click', async () => {
    const date = $('sess-admin-date').value;
    const startsAt = new Date(`${date}T${$('sess-admin-start').value}`);
    const endsAt = new Date(`${date}T${$('sess-admin-end').value}`);
    if (!date || isNaN(startsAt) || isNaN(endsAt)) { toast('Pick a valid date, start time and end time.'); return; }
    if (endsAt <= startsAt) { toast('The end time needs to be after the start time.'); return; }
    save.disabled = true; sessionBusy = true;
    try {
      const d = await api(`/api/sessions/${encodeURIComponent(s.token)}/admin/edit`, {
        method: 'POST',
        body: {
          playerId: me.id,
          title: $('sess-admin-title').value,
          location: $('sess-admin-location').value,
          note: $('sess-admin-note').value,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          spots: Number($('sess-admin-spots').value),
          courtCount: Number($('sess-admin-court-count').value),
          courtsReserved: $('sess-admin-courts-reserved').value === 'yes',
        },
      });
      currentSession = d.session;
      sessionBusy = false;
      await loadMySessions(); renderUpcoming();
      renderSession();
      toast('Sesh details saved.');
    } catch (e) { sessionBusy = false; save.disabled = false; toast(e.message); }
  });
  details.querySelectorAll('[data-sess-admin]').forEach(btn => btn.addEventListener('click', async () => {
    const action = btn.dataset.sessAdmin;
    const p = [...(s.confirmed || []), ...(s.waitlist || [])].find(x => String(x.id) === btn.dataset.id);
    if (!p) return;
    if (action === 'remove' && !confirm(`Remove ${p.name} from this sesh? The waitlist moves up if a spot opens, and they can say I'm in again with the link.`)) return;
    if (action === 'to-waitlist' && !confirm(`Move ${p.name} to the back of the waitlist? The first person waiting takes the spot.`)) return;
    btn.disabled = true; sessionBusy = true;
    try {
      const d = await api(`/api/sessions/${encodeURIComponent(s.token)}/admin/roster`, {
        method: 'POST', body: { playerId: me.id, memberId: p.id, action },
      });
      currentSession = d.session;
      sessionBusy = false;
      await loadMySessions(); renderUpcoming();
      renderSession();
      toast(action === 'remove' ? `${p.name} removed.` : 'Roster updated.');
    } catch (e) { sessionBusy = false; btn.disabled = false; toast(e.message); }
  }));
}

function renderSession() {
  const s = currentSession;
  if (!s) return;
  const confirmed = s.confirmed || [], waitlist = s.waitlist || [];
  const count = s.confirmedCount !== null && s.confirmedCount !== undefined ? s.confirmedCount : confirmed.length;
  const left = s.spotsLeft !== null && s.spotsLeft !== undefined ? s.spotsLeft : Math.max(0, s.spots - count);
  const cancelled = !!s.cancelledAt, started = !!s.startedCrewId;
  const past = new Date(s.endsAt).getTime() <= Date.now();
  const ended = !!s.startedEndedAt || past; // ended early, or the scheduled end time arrived
  const pos = sessWaitlistPos(s);
  const amConfirmed = s.myStatus === 'confirmed' || !!s.isOrganizer;
  const openShown = Math.min(left, 16);

  let banner = '', eyebrow = "You're invited";
  if (cancelled) {
    eyebrow = 'Sesh cancelled';
    banner = `<div class="sess-confirm bad"><div class="sess-check">✕</div>
      <div><h1>This sesh was cancelled</h1><p>The organizer called it off — no spots to grab here.</p></div></div>`;
  } else if (ended) {
    eyebrow = 'Sesh ended';
  } else if (started) {
    eyebrow = 'Sesh started';
    banner = `<div class="sess-confirm"><div class="sess-check">✓</div>
      <div><h1>This sesh has started</h1><p>The courts are live — games count from here.</p></div></div>`;
  } else if (amConfirmed) {
    eyebrow = 'Upcoming sesh';
    banner = `<div class="sess-confirm"><div class="sess-check">✓</div>
      <div><h1>You're in!</h1><p>Your spot is saved. ${esc(sessDayLine(s))}</p></div></div>`;
  } else if (s.myStatus === 'waitlisted') {
    eyebrow = 'Upcoming sesh';
    banner = `<div class="sess-confirm wait"><div class="sess-check">⏳</div>
      <div><h1>You're on the waitlist</h1><p>${pos ? `#${pos} in line. ` : ''}Check back here if a spot opens — PPI can't text you yet, so this page is the latest.</p></div></div>`;
  }

  /* I'm in / I'm out at the VERY TOP of the card (Larry, Dec 10, 2026):
     one clear RSVP, with who's in still right below on the same page.
     Decline is persisted server-side; either choice can be changed
     while the sesh is still on. The organizer hosts — no Decline for
     them, they cancel instead. Cancelled/ended: no RSVP at all. */
  let rsvp = '';
  if (!cancelled && !ended) {
    if (s.isOrganizer) {
      rsvp = `<div class="sess-rsvp host"><button class="sess-rsvp-btn join selected" type="button" disabled aria-pressed="true">✓ You're hosting</button></div>`;
    } else {
      const joinSel = s.myStatus === 'confirmed' || s.myStatus === 'waitlisted';
      const decSel = s.myStatus === 'declined';
      const joinLabel = s.myStatus === 'confirmed' ? "✓ I'm in"
        : s.myStatus === 'waitlisted' ? '✓ On waitlist'
        : left > 0 ? "✓ I'm in" : '✓ Waitlist';
      rsvp = `<div class="sess-rsvp">
        <button class="sess-rsvp-btn join${joinSel ? ' selected' : ''}" type="button" data-sess="join" aria-pressed="${joinSel}"${joinSel ? ' disabled' : ''}>${joinLabel}</button>
        <button class="sess-rsvp-btn decline${decSel ? ' selected' : ''}" type="button" data-sess="decline" aria-pressed="${decSel}"${decSel ? ' disabled' : ''}>✕ I'm out</button>
      </div>`;
    }
  }

  /* An outsider who accepts a crew sesh joins the crew too (Larry,
     Dec 11, 2026) — say so plainly right under the RSVP, before the
     tap. Members (invitedCrewMember) and the organizer don't need it. */
  const crewJoinNote = (!cancelled && !ended && s.crew && !s.invitedCrewMember && !s.isOrganizer)
    ? `<p class="sess-crew-note">This sesh is part of ${esc(s.crew.name)}. Joining it — waitlist too — also adds you to that crew.</p>` : '';

  const sessFormat = s.gameFormat || 'open_play';
  const formatDetails = `
    <div class="sess-detail"><span class="label">Game format</span>
      <span class="value">${formatIconHtml(sessFormat)} ${esc(formatLabel(sessFormat, s.formatLabel))}</span></div>
    ${s.courtCount ? `<div class="sess-detail"><span class="label">Courts</span><span class="value">${esc(s.courtCount)}</span></div>` : ''}
    ${sessFormat !== 'open_play' ? `<div class="sess-detail"><span class="label">Rounds</span><span class="value">${esc(s.roundsTarget || 6)}-round target</span></div>
    <div class="sess-detail"><span class="label">Session podium</span><span class="value">${s.showPodium ? '1st, 2nd and 3rd' : 'Off'}</span></div>
    <p class="sess-format-note">Matchups don’t use PPI. Every game still moves everyone’s PPI.</p>` : ''}`;
  const details = formatDetails + `
    <div class="sess-detail"><span class="label">Courts reserved</span>
      ${s.courtsReserved ? '<span class="sess-pill">Yes</span>' : '<span class="value">No</span>'}</div>
    ${s.organizer ? `<div class="sess-detail"><span class="label">Organizer</span>
      <span class="sess-organizer">${sessAvatarHtml(s.organizer, !!(me && s.organizer.id === me.id))}
      <span><span class="value">${esc(s.organizer.name)}</span>${s.crew ? `<small>${esc(s.crew.name)}</small>` : ''}</span></span></div>` : ''}`;

  let actions = '';
  const shareLinks = `<div class="sess-linkrow">
      <button type="button" data-sess="share">Share invite</button>
      <button type="button" data-sess="copy">Copy link</button></div>`;
  if (!cancelled && ended) {
    actions = '<p class="sess-fine">This sesh is over. It comes off your page on its own 24 hours after play ended.</p>' +
      (me && amConfirmed && !s.removedFromMyPage
        ? '<button class="btn secondary sess-btn" type="button" data-sess="remove-from-my-page">Remove from my page</button>' : '');
  } else if (!cancelled && started) {
    if (me && (s.isOrganizer || s.myStatus === 'confirmed')) {
      actions = `<button class="btn primary sess-btn" type="button" data-sess="open">Open the sesh</button>`;
    } else actions = shareLinks;
  } else if (!cancelled && amConfirmed) {
    if (isSessionGameDay(s)) {
      actions += `<button class="btn primary sess-btn" type="button" data-sess="start">⚡ Start the sesh</button>`;
    }
    actions += `
      <a class="btn ${isSessionGameDay(s) ? 'secondary' : 'primary'} sess-btn" href="/api/sessions/${encodeURIComponent(s.token)}/calendar">Add to calendar</a>
      <button class="btn secondary sess-btn" type="button" data-sess="share">Share invite</button>
      ${s.isOrganizer ? '<div class="sess-linkrow"><button type="button" data-sess="copy">Copy link</button></div>' : ''}
      <div class="sess-saved"><span>📌</span><span><b>Saved to Upcoming</b> under your player card, so it's there when you open PPI.</span></div>
`;
  } else if (!cancelled && s.myStatus === 'waitlisted') {
    actions = `${shareLinks}
      <div class="sess-saved"><span>📌</span><span><b>Saved to Upcoming</b> under your player card, so it's there when you open PPI.</span></div>`;
  } else if (!cancelled) {
    actions = shareLinks; // the RSVP lives at the top — no duplicate join button
  }

  /* Go-live note: small muted text at the very bottom of the card,
     after the actions (Larry, Dec 10, 2026 — "it doesn't have to be
     like big anywhere"). Organizer/confirmed only, and only before
     the sesh starts; never once live, cancelled, or ended. */
  const goLiveNote = (!cancelled && !ended && !started && amConfirmed)
    ? `<p class="sess-fine">${esc(sessGoLiveLine(s))}</p>` : '';

  $('session-wrap').innerHTML = `
    ${me ? `<button class="btn sess-back" type="button" data-sess="home">${sessionBackView === 'crew' ? '← Back to my crews' : '← Home'}</button>` : ''}
    <div class="card sess-card">
      ${rsvp}
      ${crewJoinNote}
      ${banner}
      <div class="sess-eyebrow">${esc(eyebrow)}</div>
      <div class="sess-title${banner ? ' smaller' : ''}">${esc(sessTitle(s))}</div>
      <div class="sess-when">${esc(fmtSessionWhen(s))}</div>
      ${s.location ? `<div class="sess-where"><strong>${esc(s.location)}</strong></div>` : ''}
      <div class="sess-spots">
        <div class="sess-spots-top"><div class="sess-spots-count">${count} of ${s.spots} spots</div>
        <div class="sess-spots-note">${cancelled ? 'Cancelled' : ended ? 'Ended' : left > 0 ? `${left} spot${left === 1 ? '' : 's'} left` : `Full${waitlist.length ? ` · ${waitlist.length} waiting` : ''}`}</div></div>
        <div class="sess-bar"><i style="width:${s.spots ? Math.min(100, count / s.spots * 100) : 0}%"></i></div>
      </div>
      <div class="sess-details">${details}</div>
      ${s.note ? `<div class="sess-note">${esc(s.note)}</div>` : ''}
      <div class="sess-section-head"><h2>Who's in</h2><span>${count} player${count === 1 ? '' : 's'}</span></div>
      <div class="sess-roster">
        ${confirmed.map(p => sessTile(p)).join('')}
        ${cancelled || ended ? '' : '<div class="sess-player open"><div class="sess-avatar empty">+</div><div class="sess-pname">Open</div><div class="sess-ppi">spot</div></div>'.repeat(openShown)}
      </div>
      ${!cancelled && !ended && left > openShown ? `<p class="sess-fine">…plus ${left - openShown} more open spots.</p>` : ''}
      ${waitlist.length ? `
        <div class="sess-section-head"><h2>Waitlist</h2><span>${waitlist.length} waiting</span></div>
        <div class="sess-roster">${waitlist.map((p, i) => sessTile(p, i + 1)).join('')}</div>` : ''}
      ${sessionAdminHtml(s, cancelled, ended, started)}
      ${actions}
      ${goLiveNote}
    </div>`;

  $('session-wrap').querySelectorAll('[data-sess]').forEach(b =>
    b.addEventListener('click', () => sessionButton(b.dataset.sess)));
  wireSessionAdmin(s);
}

function sessionButton(what) {
  const s = currentSession;
  if (!s) return;
  if (what === 'home') { switchView(sessionBackView); return; }
  if (what === 'share') {
    shareUrlOnly(`${location.origin}/sesh/${encodeURIComponent(s.token)}`);
    return;
  }
  if (what === 'copy') {
    const url = `${location.origin}/sesh/${encodeURIComponent(s.token)}`;
    if (!navigator.clipboard) { toast(url); return; }
    navigator.clipboard.writeText(url)
      .then(() => toast('Invite link copied.'))
      .catch(() => toast(url));
    return;
  }
  if ((what === 'join' || what === 'decline') && !me) {
    // No card yet: remember the sesh, send them through create / Welcome
    // back, and showApp brings them back to this preview afterwards.
    localStorage.setItem('ppbr_pending_sesh', s.token);
    showOnboarding();
    return;
  }
  // Declining with no spot at stake is one tap; giving up a confirmed
  // spot or a waitlist place asks first, like every destructive tap.
  if (what === 'decline' && s.myStatus !== 'confirmed' && s.myStatus !== 'waitlisted') {
    sessionAction('decline'); return;
  }
  if (what === 'decline' || what === 'cancel') {
    pendingSessionAction = what;
    $('session-modal-title').textContent = what === 'cancel' ? 'Cancel this sesh?'
      : s.myStatus === 'waitlisted' ? "I'm out — leave the waitlist?" : "I'm out?";
    $('session-modal-text').textContent = what === 'cancel'
      ? 'Are you sure you want to cancel this sesh? Everyone\'s spots will be released, and the invite link will show it as cancelled.'
      : s.myStatus === 'waitlisted'
        ? 'Are you sure? You\'ll lose your place in line. You can join again later if there is room.'
        : 'Are you sure you can\'t make it? Your spot will open up for someone else. You can join again later if there is room.';
    $('session-modal-yes').textContent = what === 'cancel' ? 'Yes, cancel the sesh' : 'Yes';
    $('session-modal').classList.remove('hidden');
    return;
  }
  if (what === 'open') { openStartedSesh(s.startedCrewId); return; }
  sessionAction(what); // join | decline | start
}

async function sessionAction(action) {
  const s = currentSession;
  if (!s || !me || sessionBusy) return;
  sessionBusy = true;
  try {
    const d = await api(`/api/sessions/${encodeURIComponent(s.token)}/${action}`,
      { method: 'POST', body: { playerId: me.id } });
    if (d.crews) myCrews = d.crews;
    if (d.seshSessions) mySeshSessions = d.seshSessions;
    currentSession = d.session || s;
    sessionBusy = false;
    await loadMySessions(); renderUpcoming();
    if (action === 'start') {
      toast('Sesh started — go log some games!');
      await openStartedSesh(d.crewId || currentSession.startedCrewId);
      return;
    }
    if (action === 'remove-from-my-page') {
      toast('Removed from your page. Your games and PPI stay.');
      await refreshAll();
      switchView('crew');
      return;
    }
    renderSession();
    if (action === 'join') toast(currentSession.myStatus === 'waitlisted' ? "You're on the waitlist." : "You're in!");
    if (action === 'decline') toast("You're out — it's off your card.");
    if (action === 'cancel') toast('Sesh cancelled.');
  } catch (e) {
    sessionBusy = false;
    toast(e.message);
    refreshCurrentSession(); // e.g. the last spot just went — show the truth
  }
}

async function openStartedSesh(crewId) {
  if (!crewId) return;
  if (!await openCrewDetail(crewId)) { toast('That sesh isn\'t on your crew list yet — try again in a second.'); return; }
  switchView('crew', { keepCrewScreen: true }); // straight to the sesh's own page
}

/* ================= PHOTO EDITOR =================
 * Anti-distortion design (learned the hard way on iPhone):
 * - The photo is DOWNLOADED INTO A WORKING CANVAS capped at 1024px on its
 *   longest side. The editor only ever displays that downscaled copy.
 * - The <img> is sized in explicit pixels and moved with translate() only —
 *   scale is UNIFORM (single zoom factor applied to both width and height),
 *   so non-uniform distortion is impossible.
 * - The saved avatar is rendered from the working canvas crop at 512x512.
 */
const PE = { work: null, workUrl: null, z: 1, tx: 0, ty: 0, stage: 0, pointers: new Map(), pinchD: 0, pinchZ: 1 };

function peScale() {
  const base = Math.max(PE.stage / PE.work.width, PE.stage / PE.work.height);
  return base * PE.z;
}
function peClamp() {
  const s = peScale();
  const w = PE.work.width * s, h = PE.work.height * s;
  PE.tx = Math.min(0, Math.max(PE.stage - w, PE.tx));
  PE.ty = Math.min(0, Math.max(PE.stage - h, PE.ty));
}
function peRender() {
  if (!PE.work) return;
  const s = peScale();
  const img = $('pe-img');
  img.style.width = `${PE.work.width * s}px`;
  img.style.height = `${PE.work.height * s}px`;
  img.style.transform = `translate(${PE.tx}px, ${PE.ty}px)`;
  // live circular preview drawn from the same crop
  const prev = document.createElement('canvas');
  prev.width = prev.height = 128;
  const crop = peCropRect();
  prev.getContext('2d').drawImage(PE.work, crop.x, crop.y, crop.size, crop.size, 0, 0, 128, 128);
  $('pe-preview-img').src = prev.toDataURL('image/png');
}
function peCropRect() {
  const s = peScale();
  return { x: -PE.tx / s, y: -PE.ty / s, size: PE.stage / s };
}
function peZoomAt(newZ, cx, cy) {
  const s0 = peScale();
  const wx = (cx - PE.tx) / s0, wy = (cy - PE.ty) / s0; // work coords under the focal point
  PE.z = Math.min(4, Math.max(1, newZ));
  const s1 = peScale();
  PE.tx = cx - wx * s1;
  PE.ty = cy - wy * s1;
  $('pe-slider').value = PE.z;
  peClamp(); peRender();
}

function openPhotoEditorFromFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1024;
      const r = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * r));
      c.height = Math.max(1, Math.round(img.naturalHeight * r));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      PE.work = c;
      PE.workUrl = c.toDataURL('image/jpeg', 0.92);
      $('pe-img').src = PE.workUrl;
      $('photo-modal').classList.remove('hidden');
      requestAnimationFrame(() => {
        PE.stage = $('pe-stage').clientWidth;
        PE.z = 1; $('pe-slider').value = 1;
        const s = peScale();
        PE.tx = (PE.stage - PE.work.width * s) / 2;
        PE.ty = (PE.stage - PE.work.height * s) / 2;
        peClamp(); peRender();
      });
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

async function peSave() {
  const out = document.createElement('canvas');
  out.width = out.height = 512;
  const crop = peCropRect();
  out.getContext('2d').drawImage(PE.work, crop.x, crop.y, crop.size, crop.size, 0, 0, 512, 512);
  const dataUrl = out.toDataURL('image/jpeg', 0.88);
  try {
    const data = await api(`/api/players/${me.id}/photo`, { method: 'POST', body: { photo: dataUrl } });
    me = data.player;
    $('photo-modal').classList.add('hidden');
    toast('Photo saved — it\'s on your tile now.');
    await refreshAll();
  } catch (e) { toast(e.message); }
}

/* The big Log game button (Larry, Dec 11, 2026): "if a player is in a
   sesh at that time that quick log score button should take them
   directly to the sesh they are currently in." Fresh state first (a
   sesh may have gone live by itself), then: format sesh -> its own
   page, where the assigned courts and score entry live; open-play
   sesh -> straight into logging a game in it; no live sesh -> the
   normal picker. Several live at once (a sesh an hour out can already
   be live) -> one small which-court picker, most recent first. */
async function goToLiveSesh(live) {
  if (live.gameFormat && live.gameFormat !== 'open_play') {
    if (await openCrewDetail(live.id)) { switchView('crew', { keepCrewScreen: true }); return; }
    switchView('log'); return;
  }
  switchView('log');
  await pickLogCrew(live.id);
}
async function openLogGame() {
  await refreshMyCrews();
  const live = myCurrentSeshes || [];
  liveSeshPicker = null;
  if (!live.length) { switchView('log'); return; }
  if (live.length > 1) { liveSeshPicker = live; switchView('log'); renderLog(); return; }
  await goToLiveSesh(live[0]);
}

/* ================= EVENTS ================= */

function wireEvents() {
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
    if (t.id === 'tab-sesh') return openCreateSesh('home');
    if (t.id === 'tab-log') return openLogGame();
    switchView(t.dataset.view);
  }));

  // Create a sesh — one flow, wherever it starts
  $('btn-plan-back').addEventListener('click', backFromCreateSesh);
  $('btn-create-session').addEventListener('click', submitCreateSesh);
  document.querySelectorAll('input[name="sesh-in-crew"], input[name="sesh-when"], input[name="plan-game-format"]')
    .forEach(r => r.addEventListener('change', updateCreateSeshForm));
  $('session-modal-no').addEventListener('click', () => {
    pendingSessionAction = null;
    $('session-modal').classList.add('hidden');
  });
  $('session-modal-yes').addEventListener('click', () => {
    const action = pendingSessionAction;
    pendingSessionAction = null;
    $('session-modal').classList.add('hidden');
    if (action) sessionAction(action);
  });

  // "Never had a rating?" guide (Larry, Dec 10, 2026): tapping a range
  // fills the sign-up rating with a starting number they can still edit.
  const closeRatingGuide = () => $('rating-guide-modal').classList.add('hidden');
  $('btn-rating-guide').addEventListener('click', () => {
    $('rating-guide-modal').classList.remove('hidden');
  });
  $('btn-rating-guide-done').addEventListener('click', closeRatingGuide);
  $('btn-rating-guide-x').addEventListener('click', closeRatingGuide);
  $('rating-guide-modal').addEventListener('click', (e) => {
    if (e.target === $('rating-guide-modal')) closeRatingGuide();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('rating-guide-modal').classList.contains('hidden')) closeRatingGuide();
  });
  document.querySelectorAll('[data-rating-fill]').forEach((row) => {
    row.addEventListener('click', () => {
      $('ob-dupr').value = row.dataset.ratingFill;
      closeRatingGuide();
    });
  });

  $('ob-create').addEventListener('click', async () => {
    const err = $('ob-error');
    err.classList.add('hidden');
    try {
      const data = await api('/api/players', {
        method: 'POST',
        body: {
          name: $('ob-name').value, officialDupr: $('ob-dupr').value,
          phone: $('ob-phone').value,
        },
      });
      me = data.player;
      store.meId = String(me.id);
      const code = pendingJoinCode || $('ob-code').value.trim();
      if (code) await joinCrew(code, true);
      pendingJoinCode = null;
      toast('Card created — welcome to PPI!');
      await showApp();
    } catch (e) {
      if (e.data && e.data.code === 'DUPLICATE_PHONE' && e.data.existingPlayer) {
        dupPlayer = e.data.existingPlayer;
        $('dup-text').textContent =
          `The number you entered is already on ${dupPlayer.name}'s card (PPI ${fmt(dupPlayer.ppbr)}). No second card was created — load the one you have instead.`;
        $('dup-modal').classList.remove('hidden');
      } else {
        err.textContent = e.message;
        err.classList.remove('hidden');
      }
    }
  });

  $('dup-load').addEventListener('click', async () => {
    if (!dupPlayer) return;
    me = dupPlayer;
    store.meId = String(me.id);
    $('dup-modal').classList.add('hidden');
    const code = pendingJoinCode || $('ob-code').value.trim();
    if (code) await joinCrew(code, true);
    pendingJoinCode = null;
    dupPlayer = null;
    toast(`Welcome back, ${me.name.split(' ')[0]} — your card is on this browser now.`);
    await showApp();
  });
  $('dup-back').addEventListener('click', () => { $('dup-modal').classList.add('hidden'); dupPlayer = null; });

  $('ob-reclaim').addEventListener('click', async () => {
    const msg = $('ob-reclaim-msg');
    msg.textContent = '';
    try {
      const data = await api('/api/players/reclaim', {
        method: 'POST',
        body: { phone: $('ob-reclaim-phone').value },
      });
      me = data.player;
      store.meId = String(me.id);
      if (pendingJoinCode) { await joinCrew(pendingJoinCode, true); pendingJoinCode = null; }
      toast(`Welcome back, ${me.name.split(' ')[0]} — your card is on this browser now.`);
      await showApp();
    } catch (e) { msg.textContent = e.message; }
  });

  $('ob-join').addEventListener('click', async () => {
    const msg = $('ob-join-msg');
    if (!me) { msg.textContent = 'Create your player card first (above) — then the code joins you instantly.'; return; }
    const ok = await joinCrew($('ob-code').value.trim());
    if (ok) { msg.textContent = 'You\'re in!'; await showApp(); }
  });

  $('graph-day').addEventListener('click', () => { graphMode = 'day'; renderGraph(); });
  $('graph-match').addEventListener('click', () => { graphMode = 'match'; renderGraph(); });
  $('log-search').addEventListener('input', renderLog);
  $('log-pick-quick').addEventListener('click', pickLogQuick);
  $('log-change-context').addEventListener('click', backToLogPicker);
  $('qg-partner-search').addEventListener('input', () => { clearTimeout(qPartnerTimer); qPartnerTimer = setTimeout(() => runQuickSearch('partner'), 120); });
  $('qg-opp-search').addEventListener('input', () => { clearTimeout(qOppTimer); qOppTimer = setTimeout(() => runQuickSearch('opp'), 120); });

  document.querySelectorAll('.step-btn').forEach(b => b.addEventListener('click', () => {
    const el = $(b.dataset.target);
    const v = Math.min(30, Math.max(0, Number(el.textContent) + Number(b.dataset.d)));
    el.textContent = String(v);
    $('log-done').classList.add('hidden');
  }));
  $('btn-submit-game').addEventListener('click', submitGame);
  $('duplicate-game-cancel').addEventListener('click', () => {
    pendingDuplicateGame = null;
    $('duplicate-game-modal').classList.add('hidden');
  });
  $('duplicate-game-yes').addEventListener('click', async () => {
    if (!pendingDuplicateGame) return;
    const payload = { ...pendingDuplicateGame, confirmDuplicate: true };
    pendingDuplicateGame = null;
    $('duplicate-game-modal').classList.add('hidden');
    await postGame(payload);
  });
  $('dir-query').addEventListener('input', () => { clearTimeout(dirTimer); dirTimer = setTimeout(renderDirectory, 120); });
  $('ms-query').addEventListener('input', () => { clearTimeout(msTimer); msTimer = setTimeout(runMemberSearch, 120); });
  $('dir-invite-toggle').addEventListener('click', () => {
    const body = $('dir-invite-body');
    body.classList.toggle('hidden');
    $('dir-invite-chev').textContent = body.classList.contains('hidden') ? '▸' : '▾';
  });
  const toggleRoster = () => setRosterOpen($('roster-body').classList.contains('hidden'));
  $('roster-toggle').addEventListener('click', toggleRoster);
  $('roster-toggle').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRoster(); }
  });
  $('activity-toggle').addEventListener('click', () => {
    const body = $('activity-body');
    body.classList.toggle('hidden');
    $('activity-chev').textContent = body.classList.contains('hidden') ? '▸' : '▾';
  });
  $('mygames-toggle').addEventListener('click', () => {
    const body = $('mygames-body');
    body.classList.toggle('hidden');
    $('mygames-chev').textContent = body.classList.contains('hidden') ? '▸' : '▾';
  });
  $('awhist-toggle').addEventListener('click', () => {
    const body = $('awhist-body');
    body.classList.toggle('hidden');
    $('awhist-chev').textContent = body.classList.contains('hidden') ? '▸' : '▾';
  });
  $('invite-toggle').addEventListener('click', () => {
    const body = $('invite-body');
    body.classList.toggle('hidden');
    $('invite-chev').textContent = body.classList.contains('hidden') ? '▸' : '▾';
  });
  $('rebaseline-toggle').addEventListener('click', () => {
    const body = $('rebaseline-body');
    body.classList.toggle('hidden');
    $('rebaseline-chev').textContent = body.classList.contains('hidden') ? '▸' : '▾';
  });
  $('btn-copy-join-link').addEventListener('click', async () => {
    const url = `${location.origin}/join`;
    try { await navigator.clipboard.writeText(url); $('dir-invite-msg').textContent = 'Sign-up link copied.'; }
    catch { $('dir-invite-msg').textContent = url; }
  });
  $('btn-share-join').addEventListener('click', () => {
    shareUrlOnly(`${location.origin}/join`);
  });

  updateInstallBtn();
  $('btn-install').addEventListener('click', async () => {
    if (deferredInstall) {
      deferredInstall.prompt();
      const choice = await deferredInstall.userChoice.catch(() => ({ outcome: 'dismissed' }));
      deferredInstall = null;
      if (choice.outcome === 'accepted') { toast('PPI is on your home screen.'); updateInstallBtn(); }
      return;
    }
    openInstallWalkthrough();
  });
  $('btn-install-done').addEventListener('click', closeInstallWalkthrough);
  $('btn-install-x').addEventListener('click', closeInstallWalkthrough);
  $('btn-copy-ppi-link').addEventListener('click', copyPpiLink);
  $('install-modal').addEventListener('click', (e) => {
    if (e.target === $('install-modal')) closeInstallWalkthrough();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('install-modal').classList.contains('hidden')) closeInstallWalkthrough();
  });

  $('btn-back-crew').addEventListener('click', () => switchView(playerBackView, { keepCrewScreen: true })); // roster taps come back to that crew's page

  $('announce-x').addEventListener('click', () => {
    if (currentAnnouncement) {
      localStorage.setItem('ppbr_announce_dismissed',
        JSON.stringify({ id: currentAnnouncement.id, ts: Date.now() }));
    }
    $('announce-card').classList.add('hidden');
  });
  // One feedback form, two doors: the rotating banner button and the
  // permanent link on the player card (Larry, Dec 10, 2026). Dismissing
  // the banner only hides the banner — the card link is always there.
  const openFeedback = () => {
    $('feedback-modal').classList.add('hidden');
    switchView('feedback');
  };
  $('btn-feedback-open').addEventListener('click', openFeedback);
  $('btn-feedback-card').addEventListener('click', openFeedback);
  $('btn-feedback-back').addEventListener('click', () => switchView('home'));
  $('btn-feedback-done').addEventListener('click', () => {
    $('feedback-modal').classList.add('hidden');
    clearFeedbackForm();
    switchView('home');
  });
  $('btn-feedback-send').addEventListener('click', sendFeedback);
  $('btn-explainer').addEventListener('click', () => switchView('explainer'));
  $('my-belt').addEventListener('click', openBelts);
  $('pv-belt').addEventListener('click', openBelts);
  $('btn-explainer-back').addEventListener('click', () => switchView('home'));
  $('btn-why').addEventListener('click', () => switchView('why'));
  $('btn-why-back').addEventListener('click', () => switchView('home'));
  $('btn-why-from-explainer').addEventListener('click', () => switchView('why'));
  $('btn-explainer-from-why').addEventListener('click', () => switchView('explainer'));



  $('btn-rebaseline').addEventListener('click', async () => {
    const msg = $('rb-msg');
    try {
      const data = await api(`/api/players/${me.id}/rebaseline`, { method: 'POST', body: { officialDupr: $('rb-dupr').value } });
      me = data.player;
      msg.textContent = `Rebaselined — your PPI is now ${fmt(me.ppbr)}, synced to your current rating. Logged for your crew.`;
      await refreshAll();
    } catch (e) { msg.textContent = e.message; }
  });

  $('btn-startover').addEventListener('click', () => {
    if (!confirm('Clear this phone\'s card and go back to the blank sign-up? Your card stays on the crew roster.')) return;
    store.meId = null;
    location.href = '/';
  });

  // Removing your card asks first (confirmation modal) — the DELETE only
  // fires after "Yes, delete my card". Games stay saved and can be restored
  // onto a new card made with the same phone number (the merge restore).
  $('btn-remove-me').addEventListener('click', () => {
    $('remove-modal').classList.remove('hidden');
  });
  $('remove-cancel').addEventListener('click', () => $('remove-modal').classList.add('hidden'));
  $('remove-yes').addEventListener('click', async () => {
    $('remove-modal').classList.add('hidden');
    try {
      await api(`/api/players/${me.id}`, { method: 'DELETE' });
      store.meId = null;
      alert('Your card has been removed from PPI. Your games stay saved — rejoin with the same phone number anytime and your game history can be restored.');
      location.href = '/';
    } catch (e) { toast(e.message); }
  });
  $('veto-yes').addEventListener('click', doVeto);
  $('veto-no').addEventListener('click', () => {
    pendingVetoId = null;
    $('veto-modal').classList.add('hidden');
  });

  $('btn-copy-code').addEventListener('click', async () => {
    const crew = currentCrew(); if (!crew) return;
    try { await navigator.clipboard.writeText(crew.joinCode); $('invite-msg').textContent = 'Join code copied.'; }
    catch { $('invite-msg').textContent = `Join code: ${crew.joinCode}`; }
  });
  $('btn-share-invite').addEventListener('click', () => {
    const crew = currentCrew(); if (!crew) return;
    shareUrlOnly(joinUrl(crew.joinCode));
  });

  $('btn-add-crew').addEventListener('click', openAddCrew);
  $('btn-add-sesh').addEventListener('click', () => openCreateSesh('crew')); // straight there, no in-menu form
  $('btn-create-crew-sesh').addEventListener('click', () => {
    const crew = currentCrew();
    if (crew && crew.kind !== 'sesh') openCreateSesh('crew', crew.id);
  });
  $('btn-crew-menu-back').addEventListener('click', backToCrewMenu);
  $('btn-log-this-crew').addEventListener('click', async () => {
    const crew = currentCrew(); if (!crew) return;
    switchView('log');
    await pickLogCrew(crew.id); // straight into logging for this crew/sesh
  });
  $('btn-join-crew-code').addEventListener('click', async () => {
    const code = $('crew-join-code').value.trim();
    if (!code) { $('crew-join-msg').textContent = 'Enter a crew join code first.'; return; }
    if (await joinCrew(code)) {
      const id = joinedCrewId; joinedCrewId = null;
      $('crew-join-code').value = ''; $('crew-join-msg').textContent = '';
      await openCrewDetail(id); // land on the crew you just joined
    }
  });
  $('crew-rep').addEventListener('change', (e) => saveCrewRep(e.target));
  $('my-show-awards').addEventListener('change', (e) => saveAwardSetting('mine', e.target));

  $('btn-create-crew').addEventListener('click', async () => {
    // Standing crews only — seshes are created in the one Create a
    // sesh flow.
    const msg = $('create-crew-msg');
    msg.textContent = '';
    try {
      const data = await api('/api/crews', {
        method: 'POST',
        body: { playerId: me.id, name: $('new-crew-name').value, kind: 'crew',
          showAwards: $('new-crew-show-awards').checked },
      });
      myCrews = data.crews;
      $('new-crew-name').value = '';
      $('new-crew-show-awards').checked = true;
      msg.textContent = `Crew created — "${data.crew.name}" is live. Share its join code (${data.crew.joinCode}) to bring your group in.`;
      toast(msg.textContent);
      await openCrewDetail(data.crew.id); // straight to the new crew's own page
    } catch (e) { msg.textContent = e.message; }
  });

  $('btn-remove-sesh').addEventListener('click', async () => {
    const crew = currentCrew(); if (!crew) return;
    if (!confirm(`Remove "${crew.name}" from your page? This only removes it for you — your games, PPI and history stay.`)) return;
    const msg = $('sesh-msg');
    try {
      const d = await api(`/api/crews/${crew.id}/remove-from-my-page`, { method: 'POST', body: { playerId: me.id } });
      if (d.crews) myCrews = d.crews;
      if (d.seshSessions) mySeshSessions = d.seshSessions;
      toast('Removed from your page. Your games and PPI stay.');
      crewScreen = 'menu';
      await refreshAll();
      window.scrollTo({ top: 0 });
    } catch (e) { msg.textContent = e.message; }
  });

  $('btn-leave-crew').addEventListener('click', async () => {
    const crew = currentCrew(); if (!crew) return;
    if (!confirm(`Leave "${crew.name}"? It disappears from your list and you come off its roster. Your games there stay in the record and your PPI won't change — and you can rejoin anytime with the join link.`)) return;
    const msg = $('leave-crew-msg');
    try {
      await api(`/api/crews/${crew.id}/leave`, { method: 'POST', body: { playerId: me.id } });
      msg.textContent = `You left "${crew.name}".`;
      toast(msg.textContent);
      crewScreen = 'menu';
      await refreshAll();
      window.scrollTo({ top: 0 });
    } catch (e) { msg.textContent = e.message; }
  });

  // Tap an award card (or its Share button, which bubbles up) to share it.
  document.querySelectorAll('[data-award-card]').forEach(card => {
    card.addEventListener('click', () => shareAward(card.dataset.awardCard));
  });

  // Photo: tap my avatar -> file picker -> adjust step -> save.
  $('my-avatar').addEventListener('click', () => { $('photo-file').click(); });
  $('photo-file').addEventListener('change', (e) => {
    if (e.target.files && e.target.files[0]) openPhotoEditorFromFile(e.target.files[0]);
    e.target.value = '';
  });
  $('pe-cancel').addEventListener('click', () => $('photo-modal').classList.add('hidden'));
  $('pe-save').addEventListener('click', peSave);
  $('pe-remove').addEventListener('click', async () => {
    try {
      const data = await api(`/api/players/${me.id}/photo`, { method: 'POST', body: { photo: null } });
      me = data.player;
      $('photo-modal').classList.add('hidden');
      await refreshAll();
    } catch (e) { toast(e.message); }
  });
  $('pe-slider').addEventListener('input', (e) => {
    peZoomAt(Number(e.target.value), PE.stage / 2, PE.stage / 2);
  });
  const stage = $('pe-stage');
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    PE.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (PE.pointers.size === 2) {
      const [a, b] = [...PE.pointers.values()];
      PE.pinchD = Math.hypot(a.x - b.x, a.y - b.y);
      PE.pinchZ = PE.z;
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!PE.pointers.has(e.pointerId) || !PE.work) return;
    const prev = PE.pointers.get(e.pointerId);
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    PE.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (PE.pointers.size === 1) {
      PE.tx += dx; PE.ty += dy; peClamp(); peRender();
    } else if (PE.pointers.size === 2) {
      const [a, b] = [...PE.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const rect = stage.getBoundingClientRect();
      const cx = (a.x + b.x) / 2 - rect.left, cy = (a.y + b.y) / 2 - rect.top;
      if (PE.pinchD > 0) peZoomAt(PE.pinchZ * (d / PE.pinchD), cx, cy);
    }
  });
  const endPointer = (e) => PE.pointers.delete(e.pointerId);
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);
}

init();
