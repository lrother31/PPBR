# PPBR — Pickup Pickleball Rating (standalone pilot)

PPBR is the **unofficial** rating for pickup pickleball. It mirrors DUPR's method
as closely as possible — performance vs. expectation, weighted by margin,
recency, and player experience — so it answers: *"If these games had counted,
here's what your DUPR would have done."* It is an approximation of DUPR's
proprietary formula, never identical, and **games logged in PPBR never affect
anyone's official DUPR in any way**. A player's official DUPR is used only as
their starting baseline.

This is the standalone, deployable version of the PPBR prototype: a single
Node.js service (Express + SQLite) serving a mobile-first web app. No build
step, no external database.

## What's in the box

- **Starts blank.** First run creates exactly one crew — **Ocotillo Crew**,
  join code **OCOTILLO-PPBR** — with zero players and zero games. No sample data.
- **Create your player card** — name, official DUPR (becomes the starting
  PPBR), optional DUPR ID, optional phone. The unofficial/DUPR disclaimer is
  shown everywhere a DUPR is entered.
- **Invite that actually works** — the join page lives at a real URL,
  `/join/OCOTILLO-PPBR`. The Crew tab shows a QR code encoding that URL, a
  Copy-code button, and a Share invite button whose text includes the
  clickable link. Joining is instant — no approval gate, codes are
  case-insensitive.
- **Log a doubles game in seconds** — two labeled sections (green "Your
  partner — pick 1", red "Opponents — pick 2"), photo + first-name tiles with
  role badges, name search, and courtside quick-add of a brand-new player
  straight into the game you're logging (duplicates blocked by
  case-insensitive name match). Big-tap score steppers; tied scores are
  rejected before submit. One submission counts immediately — no per-game
  confirmation — and the form resets for the next game.
- **Veto** — any one of the four players can void a game ("Don't count this
  game") within **24 hours of the score being entered**, no reason needed.
  Voiding reverses all four rating changes and is logged in crew activity.
- **One PPBR per player** across all crews; ratings are shown within the crew
  context (crew-only visibility for the pilot).
- **Rebaseline** — re-sync PPBR to a current official DUPR at any time;
  logged and crew-visible.
- **Homepage** — current PPBR, official DUPR, 7-day and 14-day trend arrows,
  games list, and a history line graph: **Day by day** (default — one point
  per day played, PPBR at end of day, with a per-day start → end / net list)
  and **Match by match** views. Tap a point for details.
- **Shareable trend card** via the phone share sheet (Web Share API with a
  copy-to-clipboard fallback).
- **Player photos** — tap your avatar to add/change. The adjust step uses
  pinch/slider zoom and drag-to-center with a circular preview, and works on
  a downscaled (≤1024px) copy with uniform scaling only, so photos never
  distort; the saved avatar is rendered from the crop at 512×512.
- **Check-in** — a simple manual "Check in at Life Time – Ocotillo" button
  (no background location tracking).

## Run it locally

Requirements: Node.js 20 or newer.

```bash
npm install
npm start
```

Then open http://localhost:3000 — or, to test the invite flow the way a crew
member would see it, http://localhost:3000/join/OCOTILLO-PPBR.

- Port: set `PORT` (e.g. `PORT=8080 npm start`). Defaults to 3000.
- Database: `data/ppbr.db` (SQLite). Override with `PPBR_DB=/path/to/file.db`.
- To reset to a truly blank app, stop the server and delete `data/ppbr.db*`.

### Smoke test

```bash
node smoke-test.js
```

Spins up the server on a scratch database and verifies the whole pilot flow
over HTTP: blank start, player creation, lowercase-code join, quick-adds and
duplicate prevention, tie rejection, an 11–7 game moving all four ratings,
history rows, veto reversal, rebaseline, QR generation, and check-in.

## Deploy to a free host

The app is one service with a filesystem SQLite database, so pick a host that
gives the service a **persistent disk/volume** — otherwise the database resets
whenever the service restarts or redeploys.

### Option A — Render (free web service + disk)

1. Push this folder to a GitHub repo.
2. Render dashboard → **New → Web Service** → connect the repo.
3. Settings: Runtime **Node**, Build command `npm install`, Start command
   `npm start`. (Render sets `PORT` automatically; the app respects it.)
4. Add a **persistent disk** (Render: Disks → mount path e.g. `/data`) and set
   the environment variable `PPBR_DB=/data/ppbr.db` so the database survives
   deploys. Note: persistent disks are a paid add-on on Render — if you skip
   the disk, data lives on the ephemeral filesystem and is lost on redeploy.
5. Deploy. Your join link becomes `https://<your-app>.onrender.com/join/OCOTILLO-PPBR`.

### Option B — Railway

1. Push to GitHub, then Railway → **New Project → Deploy from GitHub repo**.
2. Railway detects Node and runs `npm start`; it sets `PORT` automatically.
3. Add a **volume** (service → Settings → Volumes) mounted at e.g. `/data`,
   and set `PPBR_DB=/data/ppbr.db` in Variables.
4. Generate a public domain (service → Settings → Networking). Join link:
   `https://<your-domain>/join/OCOTILLO-PPBR`.

### Option C — Fly.io

1. Install `flyctl`, run `fly launch` in this folder (pick an app name and
   region; say no to extra databases).
2. Add a volume: `fly volumes create ppbr_data --size 1`, and in `fly.toml`
   add a mount: `[mounts] source = "ppbr_data", destination = "/data"`.
3. Set the DB path: `fly secrets set PPBR_DB=/data/ppbr.db` (or an `[env]`
   entry in `fly.toml`).
4. `fly deploy`. Join link: `https://<your-app>.fly.dev/join/OCOTILLO-PPBR`.

### After deploying

1. Open the site, create **your** player card first (you're player #1).
2. Go to the **Crew** tab — the QR code and Share invite now carry your real
   join URL. Text the invite to the pilot group or print the QR for the courts.
3. The roster starts empty on purpose: the ~20 regulars join fresh on the live
   site, each creating their own card from their own official DUPR baseline.

## Notes & pilot limitations

- Sign-in is deliberately simple for the pilot: your card is remembered on
  your phone (localStorage). There are no passwords — anyone with the join
  code can join the crew, and trust comes from full visibility plus the veto,
  exactly as designed.
- Photos are stored in the database as data URLs — fine at pilot scale
  (~20 players).
- Times are stored in UTC and displayed in each viewer's local time; the
  24-hour veto window is measured from when the score was entered.
