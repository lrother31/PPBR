'use strict';
/* Dynamic share image for a scheduled-sesh invite link (Larry, Dec 10,
 * 2026): when a /sesh/:token link is texted, the preview picture itself
 * carries the PPI badge, "You're invited to the sesh!", the sesh title,
 * date/time, location and host. NO spot count anywhere on it — Larry's
 * call, and preview images are cached by iMessage & friends anyway, so
 * a count would go stale; tapping shows the live spots.
 *
 * Server-side SVG rasterized to PNG with @resvg/resvg-js (prebuilt
 * binaries, no headless browser — fits the small Render tier). Fonts are
 * bundled DejaVu Sans (see assets/fonts/LICENSE-DejaVu.txt) so text
 * renders the same everywhere, and text is MEASURED with the real font
 * before drawing: long titles/locations/host names shrink first, then
 * truncate with an ellipsis, so nothing ever hangs off the card. */
const fs = require('fs');
const path = require('path');

const FONT_FILES = [
  path.join(__dirname, '..', 'assets', 'fonts', 'DejaVuSans.ttf'),
  path.join(__dirname, '..', 'assets', 'fonts', 'DejaVuSans-Bold.ttf'),
];
const FONT_OPTS = { font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: 'DejaVu Sans' } };

const escXml = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/* "Friday, Dec 11 · 5:00–7:00 AM", always in the session's own timezone —
   the same formatting the invite page itself uses (fmtSessionWhen). */
function formatSessionWhen(s) {
  let tz = s.timezone || undefined;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = undefined; }
  const part = (date, opts, type) => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts })
      .formatToParts(date).find(x => x.type === type);
    return p ? p.value : '';
  };
  const dayKey = (d) => {
    const o = { year: 'numeric', month: '2-digit', day: '2-digit' };
    return `${part(d, o, 'year')}-${part(d, o, 'month')}-${part(d, o, 'day')}`;
  };
  const dateLabel = (d) => new Intl.DateTimeFormat('en-US',
    { timeZone: tz, weekday: 'long', month: 'short', day: 'numeric' }).format(d);
  const timeParts = (d) => {
    const o = { hour: 'numeric', minute: '2-digit', hour12: true };
    return { time: `${part(d, o, 'hour')}:${part(d, o, 'minute')}`, period: part(d, o, 'dayPeriod') };
  };
  const a = new Date(s.starts_at), b = new Date(s.ends_at);
  const ta = timeParts(a), tb = timeParts(b);
  if (dayKey(a) !== dayKey(b)) {
    return `${dateLabel(a)} · ${ta.time} ${ta.period} – ${dateLabel(b)} · ${tb.time} ${tb.period}`;
  }
  const range = ta.period === tb.period
    ? `${ta.time}–${tb.time} ${tb.period}`
    : `${ta.time} ${ta.period}–${tb.time} ${tb.period}`;
  return `${dateLabel(a)} · ${range}`;
}

let Resvg = null;
function loadResvg() {
  if (!Resvg) ({ Resvg } = require('@resvg/resvg-js'));
  return Resvg;
}

/* Exact rendered width of a line in the bundled font (resvg measures the
   real glyphs), plus a hair for side bearings the bbox leaves out. */
function measure(text, size, weight) {
  if (!text) return 0;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="200">` +
    `<text x="0" y="120" font-family="DejaVu Sans" font-weight="${weight}" ` +
    `font-size="${size}">${escXml(text)}</text></svg>`;
  const box = new (loadResvg())(svg, FONT_OPTS).getBBox();
  return box ? box.width + 6 : text.length * size * 0.6;
}

/* Fit one line into maxWidth: full size if it fits, shrink (down to
   minSize) if it nearly fits, otherwise truncate with an ellipsis at
   minSize. Returns { text, size }. */
function fitLine(text, maxWidth, baseSize, minSize, weight = 700) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { text: '', size: baseSize };
  const w = measure(clean, baseSize, weight);
  if (w <= maxWidth) return { text: clean, size: baseSize };
  const shrunk = Math.floor(baseSize * maxWidth / w);
  if (shrunk >= minSize) {
    // Bbox scaling is linear in size, but verify and step down if needed.
    let size = shrunk;
    while (size > minSize && measure(clean, size, weight) > maxWidth) size--;
    if (measure(clean, size, weight) <= maxWidth) return { text: clean, size };
  }
  let lo = 1, hi = clean.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(clean.slice(0, mid).trimEnd() + '…', minSize, weight) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return { text: clean.slice(0, lo).trimEnd() + '…', size: minSize };
}

let badgeDataUri = null;
function badge() {
  if (!badgeDataUri) {
    const png = fs.readFileSync(path.join(__dirname, '..', 'public', 'icon-512.png'));
    badgeDataUri = `data:image/png;base64,${png.toString('base64')}`;
  }
  return badgeDataUri;
}

/* 1200x630, the mockup Larry approved Dec 10, 2026 (minus the spots):
   big badge left, gold eyebrow, big headline, green title line, two
   detail lines, green pill (+ optional side note). One card, three
   invites: a scheduled sesh, general PPI sign-up, and a crew. */
function renderCardPng({ headline, title, line1, line2, line2Min = 20, pillText, pillGrey, sideLabel, sideText }) {
  const X = 478;            // content column
  const W = 668;            // ..to x=1146, same right margin as the mockup
  const t = fitLine(title, W, 48, 30);
  const a = fitLine(line1, W, 38, 20);
  const b = fitLine(line2, W, 38, line2Min);
  const pillW = Math.ceil(measure(pillText, 29, 700)) + 48;
  const sideX = X + pillW + 20;
  const side = sideText ? fitLine(sideText, 1146 - sideX, 26, 18, 400) : null;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#2e9e5b" stop-opacity="0.28"/>
      <stop offset="68%" stop-color="#2e9e5b" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="badgeClip"><circle cx="237" cy="308" r="191"/></clipPath>
  </defs>
  <rect width="1200" height="630" fill="#0d1b16"/>
  <circle cx="220" cy="315" r="310" fill="url(#glow)"/>
  <g clip-path="url(#badgeClip)">
    <image href="${badge()}" x="-15" y="56" width="504" height="504"/>
  </g>
  <g font-family="DejaVu Sans">
    <text x="${X}" y="100" font-size="23" font-weight="700" letter-spacing="4" fill="#f2c230">PPI — PICKUP PICKLEBALL INDEX</text>
    <text x="${X}" y="176" font-size="68" font-weight="700" letter-spacing="-1.5" fill="#ffffff">${escXml(headline[0])}</text>
    <text x="${X}" y="247" font-size="68" font-weight="700" letter-spacing="-1.5" fill="#ffffff">${escXml(headline[1])}</text>
    <text x="${X}" y="326" font-size="${t.size}" font-weight="700" fill="#62d68d">${escXml(t.text)}</text>
    <text x="${X}" y="382" font-size="${a.size}" font-weight="700" fill="#ffffff">${escXml(a.text)}</text>
    <text x="${X}" y="434" font-size="${b.size}" font-weight="700" fill="#c4d8cc">${escXml(b.text)}</text>
    <rect x="${X}" y="472" width="${pillW}" height="62" rx="31" fill="${pillGrey ? '#5a6b60' : '#2e9e5b'}"/>
    <text x="${X + pillW / 2}" y="513" font-size="29" font-weight="700" fill="#ffffff" text-anchor="middle">${escXml(pillText)}</text>
    ${side ? `<text x="${sideX}" y="500" font-size="26" fill="#a9c2b2">${escXml(sideLabel)}</text>
    <text x="${sideX}" y="532" font-size="${side.size}" fill="#a9c2b2">${escXml(side.text)}</text>` : ''}
  </g>
  <rect y="616" width="1200" height="14" fill="#2e9e5b"/>
</svg>`;
  return Buffer.from(new (loadResvg())(svg, FONT_OPTS).render().asPng());
}

/* A cancelled sesh keeps its details but the pill turns grey and says
   so — a fresh preview fetch never invites anybody to a sesh that is
   off (already-cached previews in a thread are out of our hands). */
function renderInvitePng({ title, when, location, host, cancelled }) {
  return renderCardPng({
    headline: ['You’re invited', 'to the sesh!'],
    title: title || 'Pickup sesh',
    line1: when,               // cross-midnight lines shrink, never lose the end time
    line2: location, line2Min: 24,
    pillText: cancelled ? 'This sesh was cancelled' : 'Tap to claim your spot',
    pillGrey: !!cancelled,
    sideLabel: 'Hosted by', sideText: host,
  });
}

/* General sign-up (/join) and crew invite (/join/:code) — same card,
   different verbiage (Larry, Dec 10, 2026). */
function renderJoinInvitePng() {
  return renderCardPng({
    headline: ['You’re invited', 'to PPI!'],
    title: 'The rating system built',
    line1: 'for pickup pickleball',
    line2: 'Games logged here don’t affect any other rating',
    pillText: 'Tap to create your player card',
  });
}

function renderCrewInvitePng({ name, kind, ended }) {
  const sesh = kind === 'sesh';
  return renderCardPng({
    headline: ['You’re invited', sesh ? 'to the sesh!' : 'to the crew!'],
    title: name || (sesh ? 'Quick Pickle Sesh' : 'PPI crew'),
    line1: 'on PPI — Pickup Pickleball Index',
    line2: 'The rating system built for pickup pickleball',
    pillText: ended ? 'This sesh has ended' : sesh ? 'Tap to join the sesh' : 'Tap to join the crew',
    pillGrey: !!ended,
  });
}

module.exports = { escXml, formatSessionWhen, renderInvitePng, renderJoinInvitePng, renderCrewInvitePng };
