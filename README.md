# Fairfelt

A private online poker table for you and your friends. Send a link, sit down, play.
Buy-ins, cash-outs and lifetime results are tracked per Google account, and every deck is
sealed before the deal, cut by the players, and checked by each player's own browser.

- No-Limit Hold'em and Pot-Limit Omaha, 2 to 10 seats
- Host controls: blinds, antes, straddle, buy-in limits, seat approval, shot clock and time bank,
  run it twice, rabbit hunting, bomb pots (one or two boards), 7-2 bounty, dollars-and-cents mode
- Ledger with settle-up suggestions, hand log, chat, per-player stats, session history
- Private head-to-head records: click a player to see your record against them; only the two of you can see it
- Show one or both cards during or after a hand, and an optional bad beat roast (with your own GIF or MP4 link)
- One small Node server, no build step, one dependency for WebSockets (`ws`) and one optional for Postgres (`pg`)

## Run it

```bash
npm install
npm start          # http://localhost:3000
```

With no configuration it runs in guest mode: anyone picks a name, and stats follow the browser.
That is enough to try it. Open the link in two browser windows and play yourself.

```bash
npm test           # 27 tests: engine, 6,000-hand fuzz, fairness maths, bots over real WebSockets
npm run audit      # statistical audit of the shuffle (see below)
```

## Turn on Google sign-in

1. Go to <https://console.cloud.google.com/apis/credentials> (create a project if asked, and
   fill in the OAuth consent screen: External, your email, app name).
2. **Create credentials > OAuth client ID > Web application.**
3. Under **Authorized JavaScript origins** add `http://localhost:3000` and, later, your public URL
   (for example `https://fairfelt-xxxx.onrender.com`). No redirect URI and no client secret are needed.
4. Copy the client ID and start the server with it:

```bash
GOOGLE_CLIENT_ID=1234-abc.apps.googleusercontent.com npm start
```

The sign-in page now shows "Continue with Google", and guest play switches off (set
`ALLOW_GUESTS=true` to keep both). A guest who signs in with Google keeps their stats: the guest
profile becomes that Google account. To keep strangers out, list your friends in `ALLOWED_EMAILS`.

## Put it online for free

The server needs to stay reachable while you play and needs somewhere to keep stats.

**Render + Neon (both have free plans, no card):**

1. Push this folder to a GitHub repository (private is fine).
2. Create a free Postgres project at <https://neon.com> and copy its connection string.
3. On <https://render.com>: **New > Web Service**, pick the repo, build command `npm install`,
   start command `npm start`, instance type **Free**. (Or **New > Blueprint**, which reads `render.yaml`.)
4. Add environment variables: `DATABASE_URL` (the Neon string), `GOOGLE_CLIENT_ID`, optionally `ALLOWED_EMAILS`.
5. Add the Render URL to the Google client's Authorized JavaScript origins.

Things to know about the free tier, checked against Render's and Neon's docs in December 2026:

- A free Render service sleeps after 15 minutes without traffic and takes about a minute to wake
  for the first visitor. An open table keeps it awake.
- Its disk is wiped whenever it sleeps or restarts. That is why `DATABASE_URL` matters: without it,
  lifetime stats would reset. Render's own free Postgres expires after 30 days; Neon's does not.
- If the server restarts mid-session, seats, stacks and the ledger come back; a hand that was in
  progress is cancelled and its bets returned, and the host presses Start again.

I have not deployed this to Render myself; the steps follow their documentation.

**Or host it yourself:** run `npm start` on any always-on machine (stats go to `./data/fairfelt.json`)
and expose it with a tunnel such as Cloudflare Tunnel or ngrok. A `Dockerfile` is included.

## Settings

| Variable | What it does |
| --- | --- |
| `PORT` | Port to listen on. Default 3000. |
| `GOOGLE_CLIENT_ID` | Enables Google sign-in. |
| `ALLOWED_EMAILS` | Comma-separated Google accounts allowed to sign in. Empty = anyone with the link. |
| `ALLOW_GUESTS` | `true`/`false`. Defaults to `true` only when Google sign-in is off. |
| `DATABASE_URL` | Postgres connection string. If set, all data lives in one JSONB row there. |
| `DATA_DIR` | Folder for `fairfelt.json` when no database is set. Default `./data`. |
| `APP_NAME` | Name in the header and browser tab. |
| `SESSION_SECRET` | Optional. Signing key for login tokens; one is generated and stored otherwise. |

## How the cards are dealt

Short version: the server commits to a deck before it can know how the players will cut it, and
every card you ever see is checked against that commitment by your own browser.

1. **Seal.** Before each hand the server draws a 256-bit seed from the operating system's
   cryptographic generator, shuffles with Fisher-Yates using unbiased (rejection-sampled) draws,
   and publishes 52 commitments: `SHA256("slot:card:salt")`. A commitment pins a card without revealing it.
2. **Cut.** Only after the seals are out, each seated player's browser sends 128 bits of fresh
   randomness. Hashed together, those seeds define a public permutation: which sealed slot is dealt
   at which position.
3. **Deal.** Positions are fixed by rule: hole cards one at a time from the dealer's left, then the
   board (a second run-out or second board takes the next cards). Nothing can depend on the betting.
4. **Check.** Each card that becomes visible to you arrives with its salt. Your browser recomputes
   the commitment and compares. The shield in the table header turns green, or red if anything is off.

Why that is enough: a deck fixed in advance, composed with a cut the dealer could not predict, is a
uniformly random deal no matter how the deck was built. The server cannot steer cards to anyone, and
it cannot change the turn or river after seeing the action. Folded hands are never opened, so nobody
learns what you mucked. (The host can choose, when ending a session, to publish every hand's seed
for a complete audit; that reveals all folded cards from the session, so it is off by default.)

What it does not do: stop whoever runs the server from reading cards out of its memory. That is true
of every online card room. Host it somewhere neutral, and the code is all here to read.
The protocol is ~100 lines in `shared/fair.js`; the browser-side checks are in `shared/verify.js`.

`npm run audit` pushes deals through the same code and tests them. A run of 100,000 deals:

```
  card x position   chi-square 2708.6 on 2601 df   p = 0.0693
  starting hands    chi-square 1225.9 on 1325 df   p = 0.9751

  pocket pairs   5.839%   expected 5.882%   z = -1.42
  suited         23.522%   expected 23.529%   z = -0.13
  pocket aces    0.464%   expected 0.452%   z = 1.35

PASS: consistent with a uniformly random deal.
```

The lobby also keeps a running "deck audit" of every card actually dealt on your server.

## How the money side works

The app keeps score; it never moves money.

- Every buy-in, top-up and cash-out goes on the table's **ledger** for the current session.
- The host ends the session from the ledger. Everyone is cashed out, the session is filed, and each
  player's lifetime numbers update: total bought in, total cashed out, result, sessions won and lost,
  hands, VPIP/PFR, showdowns, biggest pot.
- Lifetime results are stored in hundredths, so chip tables and dollar tables add up
  (1 chip = 1.00, or 100 chips = $1.00 on a dollars table).
- A session nobody returns to for 12 hours is closed automatically so chips are never stranded.

## Layout

```
server/index.js    HTTP, sign-in, lobby API, WebSocket front door
server/table.js    seats, host actions, ledger, timers, the hand loop
server/engine.js   one hand of poker as a pure state machine (betting, side pots, showdown)
server/auth.js     Google ID token verification, session tokens
server/store.js    persistence: JSON file or one Postgres row
shared/            code that runs on both server and browser: cards, SHA-256, fair deal, verification
public/            the page: index.html, app.css, app.js (no framework, no build)
test/              node --test
tools/             the shuffle audit
```

## Not included

Hi/lo games, tournaments and blind schedules, missed-blind tracking, and a hand replayer.
Fonts in `public/fonts` are under the SIL Open Font License (licences alongside).
