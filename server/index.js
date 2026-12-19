// HTTP + WebSocket front door: sign-in, the lobby API, static files, and one socket per open table.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { openStore } from './store.js';
import { signToken, readToken, verifyGoogleIdToken } from './auth.js';
import { Table, DEFAULTS, sanitize, cleanName } from './table.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

const newStats = () => ({
  hands: 0, won: 0, vpip: 0, vpipD: 0, pfr: 0, sd: 0, sdWon: 0,
  buyIn: 0, buyIns: 0, cashOut: 0, sessions: 0, sessionsWon: 0, best: 0, worst: 0, bigPot: 0,
});

export async function createApp(env = process.env, opts = {}) {
  const cfg = {
    name: env.APP_NAME || 'Fairfelt',
    googleClientId: env.GOOGLE_CLIENT_ID || '',
    // Everyone signs in with a username and password. Name-only guests are off unless you opt in.
    allowGuests: env.ALLOW_GUESTS === 'true',
    adminUser: (env.ADMIN_USER || '').trim().toLowerCase(),
    allowedEmails: (env.ALLOWED_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  };
  const store = await openStore(env, opts);
  const db = store.data;
  if (!db.secret) { db.secret = crypto.randomBytes(32).toString('hex'); store.save(); }
  const secret = env.SESSION_SECRET || db.secret;
  const verifyGoogle = opts.verifyGoogle || verifyGoogleIdToken;
  const rate = Number(env.WS_RATE_LIMIT) || 40; // messages per second per connection; nobody clicks faster

  const app = { db, cfg, save: store.save, tables: new Map() };
  for (const snap of Object.values(db.tables)) app.tables.set(snap.id, new Table(app, snap));

  function makeUser(fields) {
    const id = 'u_' + crypto.randomBytes(8).toString('hex');
    db.users[id] = { id, name: 'Player', email: null, pic: null, sub: null, guest: true, created: Date.now(), seen: Date.now(), stats: newStats(), ...fields };
    store.save();
    return db.users[id];
  }
  // Passwords are never stored: only a salted scrypt hash.
  const USERNAME = /^[A-Za-z0-9_.-]{3,20}$/;
  const hashPw = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex'); };
  const checkPw = (pw, stored) => {
    const [salt, hex] = String(stored || '').split(':');
    if (!salt || !hex) return false;
    const want = Buffer.from(hex, 'hex'), got = crypto.scryptSync(String(pw), salt, 32);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  };
  const badPw = (pw) => (typeof pw !== 'string' || pw.length < 6 || pw.length > 200 ? 'Use a password of at least 6 characters.' : null);
  const isAdmin = (u) => !!u && !!u.username && (cfg.adminUser ? u.username.toLowerCase() === cfg.adminUser : db.admin === u.id);
  // Slow down password guessing: 8 misses on one username locks it for 5 minutes.
  const misses = new Map();
  const locked = (name) => { const m = misses.get(name); return !!m && m.n >= 8 && Date.now() < m.until; };
  const miss = (name) => { const m = misses.get(name); const n = m && Date.now() < m.until ? m.n + 1 : 1; misses.set(name, { n, until: Date.now() + 5 * 60e3 }); };

  const userFromReq = (req) => {
    const uid = readToken(secret, (req.headers.authorization || '').replace(/^Bearer /, ''));
    return (uid && db.users[uid]) || null;
  };

  /** One player's record against another, from the first player's side. Only ever sent to that first player. */
  function versus(me, other) {
    const mine = me < other;
    const r = (db.h2h || {})[mine ? me + '|' + other : other + '|' + me];
    if (!r) return { net: 0, hands: 0, w: 0, l: 0 };
    return mine ? { net: r.net, hands: r.hands, w: r.w, l: r.l } : { net: -r.net, hands: r.hands, w: r.l, l: r.w };
  }

  /**
   * Wipe lifetime numbers and head-to-head records, for some players or (ids = null) for everyone.
   * Chips sitting on a counted table re-enter the fresh record as a buy-in, so the next cash-out is not phantom profit.
   */
  function resetStats(ids) {
    const hit = (uid) => !ids || ids.has(uid);
    for (const u of Object.values(db.users)) if (hit(u.id)) u.stats = newStats();
    for (const k of Object.keys(db.h2h || {})) { const [a, b] = k.split('|'); if (hit(a) || hit(b)) delete db.h2h[k]; }
    for (const t of app.tables.values()) {
      for (const [uid, L] of Object.entries(t.ledger)) if (hit(uid)) { L.rk = 0; L.rh = 0; }
      if (t.ranked) for (const s of t.seats) if (s && hit(s.uid) && db.users[s.uid]) db.users[s.uid].stats.buyIn += t.cu(s.stack);
      db.tables[t.id] = t.snapshot();
    }
    if (!ids) db.sessions = [];
    store.save();
  }

  /** What one player sees on another player's profile: who they are, and only the viewer's own record against them. */
  function profile(me, other) {
    const nights = db.sessions.filter((s) => s.players.some((p) => p.uid === me.id) && s.players.some((p) => p.uid === other.id)).slice(-8).reverse()
      .map((s) => ({ id: s.id, name: s.name, end: s.end, counted: s.counted || 'all', me: s.players.find((p) => p.uid === me.id).net, them: s.players.find((p) => p.uid === other.id).net }));
    return { id: other.id, name: other.name, username: other.username || null, pic: other.pic, since: other.created, self: me.id === other.id, vs: versus(me.id, other.id), nights };
  }

  /** Everything the lobby shows for one user. "Friends" = anyone who has opened one of your tables. */
  function home(user) {
    const mine = [...app.tables.values()].filter((t) => t.members[user.id] || t.ownerUid === user.id);
    const friends = new Set([user.id]);
    for (const t of mine) for (const uid of Object.keys(t.members)) friends.add(uid);
    const inPlay = {};
    for (const t of app.tables.values()) if (t.ranked) for (const s of t.seats) if (s) inPlay[s.uid] = (inPlay[s.uid] || 0) + t.cu(s.stack);
    const row = (u) => ({ id: u.id, name: u.name, username: u.username || null, admin: isAdmin(u), pic: u.pic, guest: u.guest, stats: u.stats, inPlay: inPlay[u.id] || 0 });
    // Other people's lifetime numbers stay private: for each of them you get only your own record against them.
    const rival = (u) => ({ id: u.id, name: u.name, pic: u.pic, vs: versus(user.id, u.id) });
    const tableIds = new Set(mine.map((t) => t.id));
    return {
      me: { ...row(user), email: user.email },
      tables: mine.sort((a, b) => b.lastActive - a.lastActive).map((t) => t.summary()),
      board: [...friends].filter((id) => id !== user.id).map((id) => db.users[id]).filter(Boolean).map(rival),
      sessions: db.sessions.filter((s) => tableIds.has(s.table) || s.players.some((p) => p.uid === user.id)).slice(-25).reverse(),
      audit: db.audit,
    };
  }

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (d) => { size += d.length; if (size > 65536) { reject(new Error('Request too large.')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { reject(new Error('Bad JSON.')); } });
    req.on('error', reject);
  });

  async function api(req, res, url) {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
    const p = url.pathname;
    try {
      if (p === '/api/config') return send(200, { name: cfg.name, googleClientId: cfg.googleClientId, allowGuests: cfg.allowGuests, defaults: DEFAULTS });

      if (p === '/api/auth/register' && req.method === 'POST') {
        const body = await readBody(req);
        const username = String(body.username || '').trim();
        if (!USERNAME.test(username)) return send(400, { error: 'Usernames are 3 to 20 letters, numbers, dots, dashes or underscores.' });
        const why = badPw(body.password);
        if (why) return send(400, { error: why });
        if (db.names[username.toLowerCase()]) return send(409, { error: 'That username is taken.' });
        // Someone already playing as a guest in this browser keeps their stats: the guest becomes the account.
        const cur = userFromReq(req);
        const u = cur && cur.guest && !cur.sub && !cur.username ? cur : makeUser({ name: username });
        u.username = username; u.pw = hashPw(body.password); u.guest = false;
        if (u.name === 'Guest' || u.name === 'Player') u.name = username;
        db.names[username.toLowerCase()] = u.id;
        if (!db.admin) db.admin = u.id;
        store.save();
        return send(200, { token: signToken(secret, u.id) });
      }

      if (p === '/api/auth/login' && req.method === 'POST') {
        const body = await readBody(req);
        const key = String(body.username || '').trim().toLowerCase();
        if (locked(key)) return send(429, { error: 'Too many wrong passwords. Try again in a few minutes.' });
        const u = db.users[db.names[key]];
        if (!u || !checkPw(body.password, u.pw)) { miss(key); return send(401, { error: 'Wrong username or password.' }); }
        misses.delete(key);
        u.seen = Date.now();
        return send(200, { token: signToken(secret, u.id) });
      }

      if (p === '/api/auth/guest' && req.method === 'POST') {
        if (!cfg.allowGuests) return send(403, { error: 'Guest play is turned off on this server. Sign in with Google.' });
        const body = await readBody(req);
        const u = makeUser({ name: cleanName(body.name) || 'Guest' });
        return send(200, { token: signToken(secret, u.id) });
      }

      if (p === '/api/auth/google' && req.method === 'POST') {
        if (!cfg.googleClientId) return send(400, { error: 'Google sign-in is not set up on this server yet.' });
        const body = await readBody(req);
        let claims;
        try { claims = await verifyGoogle(body.credential, cfg.googleClientId); } catch (e) { return send(401, { error: e.message }); }
        const email = String(claims.email || '').toLowerCase();
        if (cfg.allowedEmails.length && !cfg.allowedEmails.includes(email)) return send(403, { error: 'That Google account is not on this server\u2019s invite list.' });
        let u = db.users[db.google[claims.sub]];
        if (!u) {
          // New Google account. If a guest is signed in on this browser, link it: the guest keeps
          // their stats and seat and simply becomes this Google account.
          const cur = userFromReq(req);
          if (cur && cur.guest && !cur.sub) u = cur;
          else u = makeUser({ name: cleanName(claims.given_name || claims.name || email.split('@')[0]) || 'Player' });
          u.sub = claims.sub; u.guest = false;
          db.google[claims.sub] = u.id;
        }
        u.email = email || u.email;
        u.pic = typeof claims.picture === 'string' && claims.picture.startsWith('https://') ? claims.picture : null;
        u.seen = Date.now();
        store.save();
        return send(200, { token: signToken(secret, u.id) });
      }

      const user = userFromReq(req);
      if (!user) return send(401, { error: 'Sign in first.' });
      user.seen = Date.now();

      if (p === '/api/home') return send(200, home(user));

      const vs = p.match(/^\/api\/vs\/([\w-]+)$/);
      if (vs) {
        const other = db.users[vs[1]];
        if (!other) return send(404, { error: 'Player not found.' });
        return send(200, profile(user, other));
      }

      if (p === '/api/tables' && req.method === 'POST') {
        const body = await readBody(req);
        const id = crypto.randomBytes(8).toString('base64url').replace(/[-_]/g, 'x').slice(0, 10);
        const t = new Table(app, { id, name: cleanName(body.name) || `${user.name}'s table`, ownerUid: user.id, ranked: body.ranked !== false, settings: sanitize(body.settings || {}), members: { [user.id]: Date.now() } });
        app.tables.set(id, t);
        t.persist();
        return send(200, { id });
      }

      if (p === '/api/profile' && req.method === 'POST') {
        const body = await readBody(req);
        const name = cleanName(body.name);
        if (!name) return send(400, { error: 'Enter a name.' });
        user.name = name;
        store.save();
        return send(200, { ok: true });
      }

      if (p === '/api/password' && req.method === 'POST') {
        const body = await readBody(req);
        if (!user.username) return send(400, { error: 'This account has no password.' });
        if (!checkPw(body.current, user.pw)) return send(401, { error: 'Your current password is not right.' });
        const why = badPw(body.next);
        if (why) return send(400, { error: why });
        user.pw = hashPw(body.next);
        store.save();
        return send(200, { ok: true });
      }

      // A friend forgot their password: the admin (the first account created, or ADMIN_USER) sets a new one for them.
      if (p === '/api/admin/reset' && req.method === 'POST') {
        if (!isAdmin(user)) return send(403, { error: 'Only the admin account can reset passwords.' });
        const body = await readBody(req);
        const target = db.users[db.names[String(body.username || '').trim().toLowerCase()]];
        if (!target) return send(404, { error: 'No account with that username.' });
        const why = badPw(body.password);
        if (why) return send(400, { error: why });
        target.pw = hashPw(body.password);
        misses.delete(target.username.toLowerCase());
        store.save();
        return send(200, { ok: true });
      }

      // Start your own record over. Head-to-head is shared, so your friends' records against you go too.
      if (p === '/api/stats/reset' && req.method === 'POST') {
        resetStats(new Set([user.id]));
        return send(200, { ok: true });
      }
      if (p === '/api/admin/wipe' && req.method === 'POST') {
        if (!isAdmin(user)) return send(403, { error: 'Only the admin account can reset everyone.' });
        resetStats(null);
        return send(200, { ok: true });
      }

      const del = p.match(/^\/api\/tables\/([\w-]+)$/);
      if (del && req.method === 'DELETE') {
        const t = app.tables.get(del[1]);
        if (!t || !(t.ownerUid === user.id || t.members[user.id])) return send(404, { error: 'Table not found.' });
        if (t.ownerUid !== user.id) {
          // someone else's table: just take it off your own list
          if (t.seatOf(user.id) >= 0) return send(400, { error: 'Stand up from that table first.' });
          delete t.members[user.id];
          db.tables[t.id] = t.snapshot();
          store.save();
          return send(200, { ok: true });
        }
        if (t.hand || t.pending) return send(400, { error: 'A hand is being played. Pause the game, then delete the table.' });
        // an open session is closed first, so everyone is cashed out and the night is filed
        if (t.sessionId) t.endSession();
        t.clearTimers();
        for (const c of t.conns) c.ws.close(4004, 'closed');
        app.tables.delete(t.id);
        delete db.tables[t.id];
        store.save();
        return send(200, { ok: true });
      }
      return send(404, { error: 'Not found.' });
    } catch (e) {
      return send(400, { error: e.message || 'Something went wrong.' });
    }
  }

  function serveStatic(res, url) {
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { p = '/'; }
    let file;
    if (p === '/' || p === '/home' || p.startsWith('/t/')) file = path.join(ROOT, 'public', 'index.html');
    else if (p.startsWith('/shared/')) file = path.join(ROOT, 'shared', path.basename(p));
    else if (p.startsWith('/fonts/')) file = path.join(ROOT, 'public', 'fonts', path.basename(p));
    else file = path.join(ROOT, 'public', path.basename(p));
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] || 'application/octet-stream',
        'cache-control': p.startsWith('/fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        'cross-origin-opener-policy': 'same-origin-allow-popups', // lets the Google sign-in popup report back
        'x-content-type-options': 'nosniff',
      });
      res.end(buf);
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    if (url.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
    if (url.pathname.startsWith('/api/')) return void api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(res, url);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://local');
    if (url.pathname !== '/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const uid = readToken(secret, url.searchParams.get('token'));
      const user = uid && db.users[uid];
      const table = app.tables.get(url.searchParams.get('table'));
      if (!user) return ws.close(4001, 'sign in');
      if (!table) return ws.close(4004, 'no such table');
      const c = {
        ws, uid: user.id, user, alive: true, win: 0, n: 0,
        send(m) { if (ws.readyState === 1) ws.send(typeof m === 'string' ? m : JSON.stringify(m)); },
        err(m) { c.send({ t: 'err', m }); },
      };
      table.join(c);
      ws.on('pong', () => { c.alive = true; });
      ws.on('message', (data) => {
        c.alive = true;
        const now = Date.now();
        if (now - c.win > 1000) { c.win = now; c.n = 0; }
        if (++c.n > rate) { if (c.n === rate + 1) c.err('Too many messages at once. Give it a second.'); return; }
        let m;
        try { m = JSON.parse(data); } catch { return; }
        if (!m || typeof m !== 'object') return;
        if (m.t === 'ping') return c.send('{"t":"pong"}');
        try { table.onMessage(c, m); } catch (e) { console.error('[table]', e); }
      });
      ws.on('close', () => table.leaveConn(c));
      ws.on('error', () => {});
    });
  });

  const beat = setInterval(() => {
    for (const t of app.tables.values()) for (const c of t.conns) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      try { c.ws.ping(); } catch { /* closing */ }
    }
  }, 30000);
  const minute = setInterval(() => { for (const t of app.tables.values()) t.tick(); }, 60000);
  beat.unref(); minute.unref();

  async function close() {
    clearInterval(beat); clearInterval(minute);
    for (const t of app.tables.values()) { t.clearTimers(); for (const c of t.conns) c.ws.terminate(); }
    await new Promise((r) => server.close(r));
    await store.flush();
    await store.close();
  }
  return { server, app, store, cfg, close, makeUser, secret };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const { server, store, cfg, close } = await createApp();
  // A bug in one hand should not end everyone's night: log it and keep serving.
  process.on('uncaughtException', (e) => console.error('[uncaught]', e));
  process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { close().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 4000).unref(); });
  server.on('error', (e) => { console.error(`Could not start on port ${port}: ${e.message}`); process.exit(1); });
  server.listen(port, '0.0.0.0', () => {
    console.log(`${cfg.name} is running on http://localhost:${port}`);
    console.log(`  storage:  ${store.kind}`);
    console.log(`  sign-in:  username and password${cfg.googleClientId ? ' + Google' : ''}${cfg.allowGuests ? ' + guests' : ''}`);
  });
}
